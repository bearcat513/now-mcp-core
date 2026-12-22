import { expect, test } from "bun:test";
import { makeClient, ServiceNowError } from "../src/servicenow.ts";
import { mockServiceNow, type Handler } from "./mock-servicenow.ts";

const BASE = "https://dev1.service-now.com";
const noSleep = { sleep: async () => {} };

test("adds auth, exclude_reference_link, a User-Agent and params; returns result", async () => {
  const mock = mockServiceNow({ "/api/now/table/incident": [{ number: "INC1" }] });
  const sn = makeClient(BASE, "Bearer t0k", mock.fetch);
  const result = await sn("/api/now/table/incident", { params: { sysparm_limit: 5, sysparm_query: undefined } });

  expect(result).toEqual([{ number: "INC1" }]);
  const call = mock.calls[0]!;
  expect(call.auth).toBe("Bearer t0k");
  expect(call.headers.get("user-agent")).toStartWith("servicenow-mcp/");
  expect(call.params).toEqual({ sysparm_exclude_reference_link: "true", sysparm_limit: "5" });
});

test("sends JSON bodies", async () => {
  const mock = mockServiceNow({ "POST /api/now/table/incident": { sys_id: "x" } });
  const sn = makeClient(BASE, "Bearer t", mock.fetch);
  await sn("/api/now/table/incident", { method: "POST", body: { short_description: "hi" } });
  expect(mock.calls[0]!.body).toEqual({ short_description: "hi" });
});

test("sends binary bodies with their content type and reads byte responses", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const mock = mockServiceNow({
    "POST /api/now/attachment/file": { sys_id: "a1" },
    "/api/now/attachment/a1/file": () => ({ body: png, headers: { "content-type": "image/png" } }),
  });
  const sn = makeClient(BASE, "Bearer t", mock.fetch);
  expect(await sn("/api/now/attachment/file", { method: "POST", binary: { data: png, contentType: "image/png" } })).toEqual({ sys_id: "a1" });
  expect(mock.calls[0]!.headers.get("content-type")).toBe("image/png");
  expect(mock.calls[0]!.body).toEqual(png);
  const file = await sn("/api/now/attachment/a1/file", { responseType: "bytes" });
  expect([...file.data]).toEqual([...png]);
  expect(file.contentType).toBe("image/png");
});

test("DELETE with an empty 204 response returns undefined", async () => {
  const mock = mockServiceNow({ "DELETE /api/now/table/sp_theme/x": () => ({ status: 204, body: null }) });
  const sn = makeClient(BASE, "Bearer t", mock.fetch);
  expect(await sn("/api/now/table/sp_theme/x", { method: "DELETE" })).toBeUndefined();
});

test("throws ServiceNowError with the ServiceNow message and a hint on non-2xx", async () => {
  const mock = mockServiceNow({
    "/api/now/table/incident": () => ({
      status: 401,
      body: { error: { message: "User Not Authenticated", detail: "Required to provide Auth information" } },
    }),
  });
  const sn = makeClient(BASE, "Bearer bad", mock.fetch);
  const err = await sn("/api/now/table/incident").catch((e) => e);
  expect(err).toBeInstanceOf(ServiceNowError);
  expect(err.status).toBe(401);
  expect(err.message).toStartWith("ServiceNow 401: User Not Authenticated – Required to provide Auth information. ");
  expect(err.message).toContain("sign in to ServiceNow again");
});

test("treats non-JSON success (e.g. a login page) as an error", async () => {
  const sn = makeClient(BASE, "Bearer t", async () => new Response("<html>login</html>", { status: 200 }));
  await expect(sn("/api/now/table/incident")).rejects.toThrow(/non-JSON/);
});

test("does not follow redirects", async () => {
  let redirect: RequestInit["redirect"];
  const sn = makeClient(BASE, "Bearer t", async (_url, init) => {
    redirect = init?.redirect;
    return new Response(null, { status: 302, headers: { Location: "/login.do" } });
  });
  const err = await sn("/api/now/table/incident").catch((e) => e);
  expect(redirect).toBe("manual");
  expect(err.status).toBe(302);
});

test("wraps network failures", async () => {
  const sn = makeClient(BASE, "Bearer t", async () => {
    throw new TypeError("connection refused");
  });
  const err = await sn("/api/now/table/incident").catch((e) => e);
  expect(err.message).toMatch(/ServiceNow request failed/);
  expect(err.timedOut).toBe(false);
});

test("reports timeouts with advice", async () => {
  const sn = makeClient(
    BASE,
    "Bearer t",
    (_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason))),
    { timeoutMs: 10 },
  );
  const err = await sn("/api/now/table/incident").catch((e) => e);
  expect(err.timedOut).toBe(true);
  expect(err.message).toContain("timed out after");
});

const flaky = (status: number, headers: Record<string, string> = {}): Handler => {
  let n = 0;
  return () => (n++ === 0 ? { status, body: { error: { message: "slow down" } }, headers } : { body: { result: ["ok"] } });
};

test("retries a GET once on 429, honouring Retry-After", async () => {
  const waits: number[] = [];
  const mock = mockServiceNow({ "/api/now/table/incident": flaky(429, { "Retry-After": "2" }) });
  const sn = makeClient(BASE, "Bearer t", mock.fetch, { sleep: async (ms) => waits.push(ms) });
  expect(await sn("/api/now/table/incident")).toEqual(["ok"]);
  expect(mock.calls).toHaveLength(2);
  expect(waits).toEqual([2000]);
});

test("retries 503 with backoff when there is no Retry-After", async () => {
  const mock = mockServiceNow({ "/api/now/table/incident": flaky(503) });
  const sn = makeClient(BASE, "Bearer t", mock.fetch, noSleep);
  expect(await sn("/api/now/table/incident")).toEqual(["ok"]);
});

test("does not retry writes, long Retry-After waits or a second failure", async () => {
  const post = mockServiceNow({ "POST /api/now/table/incident": flaky(429) });
  await expect(makeClient(BASE, "Bearer t", post.fetch, noSleep)("/api/now/table/incident", { method: "POST", body: {} })).rejects.toThrow(/429/);
  expect(post.calls).toHaveLength(1);

  const long = mockServiceNow({ "/api/now/table/incident": flaky(429, { "Retry-After": "60" }) });
  await expect(makeClient(BASE, "Bearer t", long.fetch, noSleep)("/api/now/table/incident")).rejects.toThrow(/rate-limiting/);
  expect(long.calls).toHaveLength(1);

  const always = mockServiceNow({ "/api/now/table/incident": () => ({ status: 429, body: {} }) });
  await expect(makeClient(BASE, "Bearer t", always.fetch, noSleep)("/api/now/table/incident")).rejects.toThrow(/429/);
  expect(always.calls).toHaveLength(2);
});
