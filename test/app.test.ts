import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import type { ToolCallEvent } from "../src/audit.ts";
import { loadConfig } from "../src/config.ts";
import { mockServiceNow } from "./mock-servicenow.ts";

const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });

const whoamiCall = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn_whoami", arguments: {} } };

function setup(env: Record<string, string>) {
  const mock = mockServiceNow({ "/api/now/table/sys_user": [{ user_name: "abel.tuter" }] });
  const events: ToolCallEvent[] = [];
  const app = createApp(loadConfig({ SN_INSTANCE: "dev1", ...env }), { fetch: mock.fetch, log: (e) => events.push(e) });
  return { app, mock, events };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

test("GET /health", async () => {
  const { app } = setup({ SN_AUTH_MODE: "user" });
  const res = await app.request("/health");
  expect(await res.json()).toEqual({
    ok: true,
    instance: "https://dev1.service-now.com",
    authMode: "user",
    readOnly: true,
  });
});

describe("user mode", () => {
  test("rejects requests without a bearer token", async () => {
    const { app, mock } = setup({ SN_AUTH_MODE: "user" });
    const res = await app.request(rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("Bearer");
    expect(mock.calls).toHaveLength(0);
  });

  test("lists tools over Streamable HTTP", async () => {
    const { app } = setup({ SN_AUTH_MODE: "user" });
    const res = await app.request(rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer user-tok" }));
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.result.tools.map((t: any) => t.name)).toContain("sn_whoami");
  });

  test("forwards the caller's token to ServiceNow and audits the real user", async () => {
    const { app, mock, events } = setup({ SN_AUTH_MODE: "user" });
    const res = await app.request(rpc(whoamiCall, { Authorization: "Bearer user-tok" }));
    const body: any = await res.json();
    expect(JSON.parse(body.result.content[0].text)).toEqual({ user_name: "abel.tuter" });
    expect(mock.calls.every((c) => c.auth === "Bearer user-tok")).toBe(true);

    await flush();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "tool_call", user_name: "abel.tuter", tool: "sn_whoami", status: 200, is_error: false });
    expect(JSON.stringify(events)).not.toContain("user-tok");
  });

  test("a bad token surfaces as a tool error, and the audit says unresolved", async () => {
    const mock = mockServiceNow({
      "/api/now/table/sys_user": () => ({ status: 401, body: { error: { message: "User Not Authenticated" } } }),
    });
    const events: ToolCallEvent[] = [];
    const app = createApp(loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user" }), { fetch: mock.fetch, log: (e) => events.push(e) });
    const body: any = await (await app.request(rpc(whoamiCall, { Authorization: "Bearer bad" }))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("401");
    await flush();
    expect(events[0]).toMatchObject({ user_name: "unresolved", is_error: true });
  });

  test("caches the user lookup per token", async () => {
    const { app, mock } = setup({ SN_AUTH_MODE: "user" });
    for (let i = 0; i < 3; i++) {
      await app.request(rpc({ ...whoamiCall, id: i }, { Authorization: "Bearer same" }));
      await flush();
    }
    // 3 tool calls + 1 audit lookup
    expect(mock.calls).toHaveLength(4);
  });
});

describe("service mode", () => {
  test("uses the integration credentials", async () => {
    const { app, mock, events } = setup({ SN_USER: "mcp", SN_PASSWORD: "pw" });
    await app.request(rpc(whoamiCall));
    expect(mock.calls[0]!.auth).toBe(`Basic ${btoa("mcp:pw")}`);
    await flush();
    expect(events[0]?.user_name).toBe("mcp");
  });

  test("enforces MCP_TOKEN when set", async () => {
    const { app } = setup({ SN_USER: "mcp", SN_PASSWORD: "pw", MCP_TOKEN: "secret" });
    expect((await app.request(rpc(whoamiCall))).status).toBe(401);
    expect((await app.request(rpc(whoamiCall, { Authorization: "Bearer wrong" }))).status).toBe(401);
    expect((await app.request(rpc(whoamiCall, { Authorization: "Bearer secret" }))).status).toBe(200);
  });
});
