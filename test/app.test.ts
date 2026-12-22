import { describe, expect, test } from "bun:test";
import { createApp } from "../src/app.ts";
import type { ToolCallEvent } from "../src/audit.ts";
import { loadConfig } from "../src/config.ts";
import { metadataRoutes, mockServiceNow } from "./mock-servicenow.ts";

const SYS_ID = "0123456789abcdef0123456789abcdef";

const rpc = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(body),
  });

const toolCall = (name: string, args: Record<string, unknown> = {}, id = 1) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const whoamiCall = toolCall("sn_whoami");

function setup(env: Record<string, string>, routes: Parameters<typeof mockServiceNow>[0] = {}) {
  const mock = mockServiceNow({ "/api/now/table/sys_user": [{ user_name: "abel.tuter" }], ...routes });
  const events: ToolCallEvent[] = [];
  let clock = 0;
  const app = createApp(loadConfig({ SN_INSTANCE: "dev1", ...env }), {
    fetch: mock.fetch,
    log: (e) => events.push(e),
    client: { sleep: async () => {} },
    now: () => clock,
  });
  return { app, mock, events, advance: (ms: number) => (clock += ms) };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

test("GET /health", async () => {
  const { app } = setup({ SN_AUTH_MODE: "user" });
  const res = await app.request("/health");
  expect(await res.json()).toEqual({
    ok: true,
    version: expect.any(String),
    instance: "https://dev1.service-now.com",
    authMode: "user",
    readOnly: true,
    profiles: { default: 11, itsm: 8, esc: 9, csm: 9, cmdb: 9, dev: 9 },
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
    expect(JSON.parse(body.result.content[0].text)).toMatchObject({ user_name: "abel.tuter" });
    expect(mock.calls.every((c) => c.auth === "Bearer user-tok")).toBe(true);

    await flush();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ event: "tool_call", user_name: "abel.tuter", tool: "sn_whoami", status: 200, is_error: false });
    expect(events[0]!.error_kind).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("user-tok");
  });

  test("a bad token surfaces as a tool error; the audit says unresolved, auth, 401", async () => {
    const mock = mockServiceNow({
      "/api/now/table/sys_user": () => ({ status: 401, body: { error: { message: "User Not Authenticated" } } }),
    });
    const events: ToolCallEvent[] = [];
    const app = createApp(loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user" }), { fetch: mock.fetch, log: (e) => events.push(e) });
    const body: any = await (await app.request(rpc(whoamiCall, { Authorization: "Bearer bad" }))).json();
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain("sign in to ServiceNow again");
    await flush();
    expect(events[0]).toMatchObject({ user_name: "unresolved", is_error: true, error_kind: "auth", sn_status: 401 });

    // The failed user lookup is cached, so a second call costs one ServiceNow call, not two.
    const before = mock.calls.length;
    await app.request(rpc(whoamiCall, { Authorization: "Bearer bad" }));
    await flush();
    expect(mock.calls.length - before).toBe(1);
  });

  test("caches the user lookup per token", async () => {
    const { app, mock } = setup({ SN_AUTH_MODE: "user" });
    for (let i = 0; i < 3; i++) {
      await app.request(rpc({ ...whoamiCall, id: i }, { Authorization: "Bearer same" }));
      await flush();
    }
    // 3 tool calls (sys_user + sys_user_grmember each) + 1 audit lookup
    expect(mock.calls).toHaveLength(7);
  });

  test("caches metadata per token, not across users", async () => {
    const { app, mock } = setup({ SN_AUTH_MODE: "user" }, metadataRoutes);
    const describe = toolCall("sn_describe_table", { table: "incident" });
    const dictCalls = () => mock.calls.filter((c) => c.path.endsWith("sys_dictionary")).length;
    await app.request(rpc(describe, { Authorization: "Bearer a" }));
    await app.request(rpc(describe, { Authorization: "Bearer a" }));
    expect(dictCalls()).toBe(1);
    await app.request(rpc(describe, { Authorization: "Bearer b" }));
    expect(dictCalls()).toBe(2);
  });
});

describe("audit details", () => {
  test("records why a call failed", async () => {
    const { app, events } = setup(
      { SN_USER: "mcp", SN_PASSWORD: "pw", SN_ALLOWED_TABLES: "incident" },
      { "/api/now/table/incident": () => ({ status: 403, body: { error: { message: "Insufficient rights" } } }) },
    );
    await app.request(rpc(toolCall("sn_query", { table: "incident", fields: ["number"] }, 1)));
    await app.request(rpc(toolCall("sn_query", { table: "sys_user" }, 2)));
    await app.request(rpc(toolCall("sn_query", { table: "BAD TABLE" }, 3)));
    await flush();
    expect(events.map((e) => [e.is_error, e.error_kind, e.sn_status])).toEqual([
      [true, "acl", 403],
      [true, "invalid_input", undefined],
      [true, "invalid_input", undefined],
    ]);
    expect(events.every((e) => e.status === 200 && typeof e.ms === "number")).toBe(true);
  });

  test("records the record and field names of a write, never the values", async () => {
    const { app, events } = setup(
      { SN_USER: "mcp", SN_PASSWORD: "pw", SN_READ_ONLY: "false", SN_WRITABLE_TABLES: "incident" },
      { ...metadataRoutes, [`PATCH /api/now/table/incident/${SYS_ID}`]: { number: "INC1" } },
    );
    await app.request(rpc(toolCall("sn_update_record", { table: "incident", sys_id: SYS_ID, values: { short_description: "secret text" } })));
    await flush();
    expect(events[0]).toMatchObject({ tool: "sn_update_record", table: "incident", is_error: false, sys_id: SYS_ID, fields: ["short_description"] });
    expect(JSON.stringify(events)).not.toContain("secret text");
  });
});

describe("rate limiting", () => {
  test("limits tool calls per caller and says when to retry", async () => {
    const { app, events, advance } = setup({ SN_AUTH_MODE: "user", MCP_RATE_LIMIT: "2" });
    const auth = { Authorization: "Bearer one" };
    expect((await app.request(rpc(whoamiCall, auth))).status).toBe(200);
    expect((await app.request(rpc(whoamiCall, auth))).status).toBe(200);
    // tools/list doesn't count
    expect((await app.request(rpc({ jsonrpc: "2.0", id: 9, method: "tools/list" }, auth))).status).toBe(200);

    const limited = await app.request(rpc(whoamiCall, auth));
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(((await limited.json()) as any).error.message).toContain("Rate limit exceeded");

    // another caller has its own bucket
    expect((await app.request(rpc(whoamiCall, { Authorization: "Bearer two" }))).status).toBe(200);

    await flush();
    expect(events.filter((e) => e.error_kind === "mcp_rate_limit")).toHaveLength(1);

    advance(30_000); // refills one call
    expect((await app.request(rpc(whoamiCall, auth))).status).toBe(200);
  });

  test("MCP_RATE_LIMIT=0 turns it off", async () => {
    const { app } = setup({ SN_USER: "mcp", SN_PASSWORD: "pw", MCP_RATE_LIMIT: "0" });
    for (let i = 0; i < 5; i++) expect((await app.request(rpc(whoamiCall))).status).toBe(200);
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
