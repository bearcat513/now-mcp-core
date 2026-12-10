import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeClient } from "../src/servicenow.ts";
import { createServer } from "../src/tools/index.ts";
import { mockServiceNow, sysDbObjectHandler, type Handler } from "./mock-servicenow.ts";

const SYS_ID = "0123456789abcdef0123456789abcdef";

async function connect(routes: Parameters<typeof mockServiceNow>[0], opts: { readOnly?: boolean; allowed?: string[] } = {}) {
  const mock = mockServiceNow(routes);
  const server = createServer(makeClient("https://dev1.service-now.com", "Bearer t", mock.fetch), {
    readOnly: opts.readOnly ?? true,
    allowedTables: opts.allowed ? new Set(opts.allowed) : null,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    return { isError: Boolean(res.isError), text, json: res.isError ? undefined : JSON.parse(text) };
  };
  return { client, call, calls: mock.calls };
}

describe("tool registration", () => {
  test("read-only mode registers only read tools", async () => {
    const { client } = await connect({});
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "sn_aggregate",
      "sn_describe_table",
      "sn_find_tables",
      "sn_get_choices",
      "sn_get_record",
      "sn_query",
      "sn_whoami",
    ]);
  });

  test("write tools appear when read-only is off", async () => {
    const { client } = await connect({}, { readOnly: false });
    const tools = (await client.listTools()).tools;
    const update = tools.find((t) => t.name === "sn_update_record");
    expect(tools.some((t) => t.name === "sn_create_record")).toBe(true);
    expect(update?.annotations?.destructiveHint).toBe(true);
    expect(tools.some((t) => t.name.includes("delete"))).toBe(false);
  });

  test("server sends instructions", async () => {
    const { client } = await connect({});
    expect(client.getInstructions()).toContain("sn_find_tables");
  });
});

describe("allowlist and validation", () => {
  test("rejects tables outside the allowlist without calling ServiceNow", async () => {
    const { call, calls } = await connect({}, { allowed: ["incident"] });
    const res = await call("sn_query", { table: "sys_user_has_role" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Table "sys_user_has_role" is not allowed');
    expect(calls).toHaveLength(0);
  });

  test("rejects malformed identifiers", async () => {
    const { call, calls } = await connect({});
    expect((await call("sn_query", { table: "incident/../sys_user" })).isError).toBe(true);
    expect((await call("sn_get_record", { table: "incident", sys_id: "nope" })).isError).toBe(true);
    expect((await call("sn_query", { table: "incident", fields: ["number^ORx"] })).isError).toBe(true);
    expect((await call("sn_find_tables", { search: "inc^ORname=x" })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("caps limit at 100", async () => {
    const { call } = await connect({});
    expect((await call("sn_query", { table: "incident", limit: 500 })).isError).toBe(true);
  });
});

describe("sn_find_tables", () => {
  test("restricts the search to allowed tables", async () => {
    const { call, calls } = await connect({ "/api/now/table/sys_db_object": sysDbObjectHandler }, { allowed: ["incident"] });
    const res = await call("sn_find_tables", { search: "inc" });
    expect(res.json).toEqual([{ name: "incident", label: "Incident", extends: "task" }]);
    expect(calls[0]!.params.sysparm_query).toBe("nameINincident^nameLIKEinc^ORlabelLIKEinc^ORDERBYname");
  });
});

describe("sn_describe_table", () => {
  test("walks the hierarchy and lets child fields override parent fields", async () => {
    const dict = [
      { name: "task", element: "number", column_label: "Number", "internal_type.name": "string", "reference.name": "", mandatory: "false", read_only: "true" },
      { name: "task", element: "state", column_label: "State", "internal_type.name": "integer", "reference.name": "", mandatory: "false", read_only: "false" },
      { name: "incident", element: "state", column_label: "Incident state", "internal_type.name": "integer", "reference.name": "", mandatory: "true", read_only: "false" },
      { name: "incident", element: "caller_id", column_label: "Caller", "internal_type.name": "reference", "reference.name": "sys_user", mandatory: "false", read_only: "false" },
    ];
    const { call, calls } = await connect({
      "/api/now/table/sys_db_object": sysDbObjectHandler,
      "/api/now/table/sys_dictionary": dict,
    });
    const res = await call("sn_describe_table", { table: "incident" });
    expect(res.json).toEqual({
      table: "incident",
      hierarchy: ["incident", "task"],
      fields: [
        { name: "caller_id", label: "Caller", type: "reference", reference: "sys_user", definedOn: "incident" },
        { name: "number", label: "Number", type: "string", read_only: true, definedOn: "task" },
        { name: "state", label: "Incident state", type: "integer", mandatory: true, definedOn: "incident" },
      ],
    });
    expect(calls.at(-1)!.params.sysparm_query).toStartWith("nameINincident,task^");
  });

  test("explains an unknown table", async () => {
    const { call } = await connect({ "/api/now/table/sys_db_object": sysDbObjectHandler });
    const res = await call("sn_describe_table", { table: "nope" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("sn_find_tables");
  });
});

describe("sn_get_choices", () => {
  test("falls back to the parent table and dedupes languages", async () => {
    const { call } = await connect({
      "/api/now/table/sys_db_object": sysDbObjectHandler,
      "/api/now/table/sys_choice": (({ params }) => ({
        body: {
          result: params.sysparm_query!.startsWith("name=task^")
            ? [
                { value: "1", label: "New" },
                { value: "1", label: "Nouveau" },
                { value: "2", label: "In Progress" },
              ]
            : [],
        },
      })) satisfies Handler,
    });
    const res = await call("sn_get_choices", { table: "incident", field: "state" });
    expect(res.json).toEqual({
      definedOn: "task",
      choices: [
        { value: "1", label: "New" },
        { value: "2", label: "In Progress" },
      ],
    });
  });
});

describe("sn_query", () => {
  test("passes sysparms and reports hasMore using one extra row", async () => {
    const rows = [{ number: "INC1" }, { number: "INC2" }, { number: "INC3" }];
    const { call, calls } = await connect({ "/api/now/table/incident": rows });
    const res = await call("sn_query", { table: "incident", query: "active=true", fields: ["number", "assigned_to.name"], limit: 2 });
    expect(res.json).toEqual({ count: 2, offset: 0, hasMore: true, records: rows.slice(0, 2) });
    expect(calls[0]!.params).toMatchObject({
      sysparm_query: "active=true",
      sysparm_fields: "number,assigned_to.name",
      sysparm_limit: "3",
      sysparm_offset: "0",
      sysparm_display_value: "true",
    });
  });

  test("returns ServiceNow errors as tool errors", async () => {
    const { call } = await connect({
      "/api/now/table/incident": () => ({ status: 403, body: { error: { message: "Insufficient rights" } } }),
    });
    const res = await call("sn_query", { table: "incident" });
    expect(res.isError).toBe(true);
    expect(res.text).toBe("ServiceNow 403: Insufficient rights");
  });
});

describe("sn_get_record", () => {
  test("fetches by sys_id", async () => {
    const { call, calls } = await connect({ [`/api/now/table/incident/${SYS_ID}`]: { number: "INC1" } });
    const res = await call("sn_get_record", { table: "incident", sys_id: SYS_ID, fields: ["number"] });
    expect(res.json).toEqual({ number: "INC1" });
    expect(calls[0]!.params.sysparm_fields).toBe("number");
  });
});

describe("sn_aggregate", () => {
  test("plain count", async () => {
    const { call, calls } = await connect({ "/api/now/stats/incident": { stats: { count: "42" } } });
    expect((await call("sn_aggregate", { table: "incident", query: "active=true" })).json).toEqual({ count: 42 });
    expect(calls[0]!.params.sysparm_count).toBe("true");
  });

  test("grouped count, sorted by count", async () => {
    const { call } = await connect({
      "/api/now/stats/incident": [
        { stats: { count: "3" }, groupby_fields: [{ field: "priority", value: "2", display_value: "2 - High" }] },
        { stats: { count: "7" }, groupby_fields: [{ field: "priority", value: "1", display_value: "1 - Critical" }] },
      ],
    });
    const res = await call("sn_aggregate", { table: "incident", group_by: ["priority"] });
    expect(res.json).toEqual({
      groups: [
        { count: 7, priority: "1 - Critical" },
        { count: 3, priority: "2 - High" },
      ],
    });
  });
});

describe("sn_whoami", () => {
  test("returns the current user", async () => {
    const user = { user_name: "abel.tuter", name: "Abel Tuter" };
    const { call, calls } = await connect({ "/api/now/table/sys_user": [user] });
    expect((await call("sn_whoami")).json).toEqual(user);
    expect(calls[0]!.params.sysparm_query).toBe("sys_id=javascript:gs.getUserID()");
  });
});

describe("write tools", () => {
  test("create POSTs the values", async () => {
    const { call, calls } = await connect({ "POST /api/now/table/incident": { number: "INC9" } }, { readOnly: false });
    const res = await call("sn_create_record", { table: "incident", values: { short_description: "VPN down", urgency: 2 } });
    expect(res.json).toEqual({ number: "INC9" });
    expect(calls[0]!.body).toEqual({ short_description: "VPN down", urgency: 2 });
  });

  test("update PATCHes the record", async () => {
    const { call, calls } = await connect({ [`PATCH /api/now/table/incident/${SYS_ID}`]: { number: "INC9" } }, { readOnly: false });
    await call("sn_update_record", { table: "incident", sys_id: SYS_ID, values: { work_notes: "checked" } });
    expect(calls[0]!.method).toBe("PATCH");
  });

  test("rejects empty values and dot-walked keys", async () => {
    const { call, calls } = await connect({}, { readOnly: false });
    expect((await call("sn_create_record", { table: "incident", values: {} })).isError).toBe(true);
    expect((await call("sn_create_record", { table: "incident", values: { "caller_id.email": "x" } })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});
