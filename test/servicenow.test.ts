import { expect, test } from "bun:test";
import { makeClient, ServiceNowError } from "../src/servicenow.ts";
import { mockServiceNow } from "./mock-servicenow.ts";

const BASE = "https://dev1.service-now.com";

test("adds auth, exclude_reference_link and params; returns result", async () => {
  const mock = mockServiceNow({ "/api/now/table/incident": [{ number: "INC1" }] });
  const sn = makeClient(BASE, "Bearer t0k", mock.fetch);
  const result = await sn("/api/now/table/incident", { params: { sysparm_limit: 5, sysparm_query: undefined } });

  expect(result).toEqual([{ number: "INC1" }]);
  const call = mock.calls[0]!;
  expect(call.auth).toBe("Bearer t0k");
  expect(call.params).toEqual({ sysparm_exclude_reference_link: "true", sysparm_limit: "5" });
});

test("sends JSON bodies", async () => {
  const mock = mockServiceNow({ "POST /api/now/table/incident": { sys_id: "x" } });
  const sn = makeClient(BASE, "Bearer t", mock.fetch);
  await sn("/api/now/table/incident", { method: "POST", body: { short_description: "hi" } });
  expect(mock.calls[0]!.body).toEqual({ short_description: "hi" });
});

test("throws ServiceNowError with the ServiceNow message on non-2xx", async () => {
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
  expect(err.message).toBe("ServiceNow 401: User Not Authenticated – Required to provide Auth information");
});

test("treats non-JSON success (e.g. a login page) as an error", async () => {
  const sn = makeClient(BASE, "Bearer t", async () => new Response("<html>login</html>", { status: 200 }));
  await expect(sn("/api/now/table/incident")).rejects.toThrow(/non-JSON/);
});

test("wraps network failures", async () => {
  const sn = makeClient(BASE, "Bearer t", async () => {
    throw new TypeError("connection refused");
  });
  await expect(sn("/api/now/table/incident")).rejects.toThrow(/ServiceNow request failed/);
});
