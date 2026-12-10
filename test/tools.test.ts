import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.ts";
import { makeClient } from "../src/servicenow.ts";
import { createServer } from "../src/tools/index.ts";
import { metadataRoutes, mockServiceNow, sysDbObjectHandler, type Handler } from "./mock-servicenow.ts";

const SYS_ID = "0123456789abcdef0123456789abcdef";
const SYS_ID2 = "fedcba9876543210fedcba9876543210";

/** Connects a client to a server built from env vars (on top of a minimal service-mode config). */
async function connect(routes: Parameters<typeof mockServiceNow>[0], env: Record<string, string> = {}) {
  const mock = mockServiceNow(routes);
  const config = loadConfig({ SN_INSTANCE: "dev1", SN_USER: "u", SN_PASSWORD: "p", ...env });
  const server = createServer(makeClient(config.baseUrl, "Bearer t", mock.fetch, { sleep: async () => {} }), config);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    return { isError: Boolean(res.isError), text, json: res.isError ? undefined : JSON.parse(text) };
  };
  const listTools = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  return { client, call, calls: mock.calls, listTools };
}

/** Calls to anything but the metadata tables. */
const dataCalls = <T extends { path: string }>(calls: T[]) =>
  calls.filter((c) => !/sys_db_object|sys_dictionary/.test(c.path));

describe("tool registration", () => {
  test("read-only mode registers only read tools", async () => {
    const { listTools } = await connect({});
    expect(await listTools()).toEqual([
      "sn_aggregate",
      "sn_customer_qbr",
      "sn_describe_table",
      "sn_find_tables",
      "sn_get_choices",
      "sn_get_journal",
      "sn_get_record",
      "sn_my_approvals",
      "sn_query",
      "sn_search_knowledge",
      "sn_whoami",
    ]);
  });

  test("knowledge and approval tools need their tables in the allowlist", async () => {
    const tools = await (await connect({}, { SN_ALLOWED_TABLES: "incident" })).listTools();
    expect(tools).not.toContain("sn_search_knowledge");
    expect(tools).not.toContain("sn_my_approvals");
    const more = await (await connect({}, { SN_ALLOWED_TABLES: "incident,kb_knowledge,sysapproval_approver" })).listTools();
    expect(more).toContain("sn_search_knowledge");
    expect(more).toContain("sn_my_approvals");
  });

  test("generic write tools need SN_WRITABLE_TABLES", async () => {
    const without = await (await connect({}, { SN_READ_ONLY: "false" })).listTools();
    expect(without.some((t) => t.includes("create") || t.includes("update"))).toBe(false);

    const { client } = await connect({}, { SN_READ_ONLY: "false", SN_WRITABLE_TABLES: "incident" });
    const tools = (await client.listTools()).tools;
    const update = tools.find((t) => t.name === "sn_update_record");
    expect(tools.some((t) => t.name === "sn_create_record")).toBe(true);
    expect(update?.annotations?.destructiveHint).toBe(true);
    expect(tools.some((t) => t.name.includes("delete"))).toBe(false);
    expect(tools.some((t) => t.name === "sn_add_comment")).toBe(false);
  });

  test("SN_WRITE_TOOLS picks the write tool groups", async () => {
    const tools = await (await connect({}, { SN_READ_ONLY: "false", SN_WRITE_TOOLS: "comments,approvals" })).listTools();
    expect(tools).toContain("sn_add_comment");
    expect(tools).toContain("sn_add_work_note");
    expect(tools).toContain("sn_approve");
    expect(tools).toContain("sn_reject");
    expect(tools).not.toContain("sn_create_record");
  });

  test("server sends instructions", async () => {
    const { client } = await connect({});
    expect(client.getInstructions()).toContain("sn_find_tables");
  });
});

describe("table allowlist, deny list and validation", () => {
  test("rejects tables outside the allowlist without calling ServiceNow", async () => {
    const { call, calls } = await connect({}, { SN_ALLOWED_TABLES: "incident" });
    const res = await call("sn_query", { table: "sys_user_has_role" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('Table "sys_user_has_role" is not allowed');
    expect(calls).toHaveLength(0);
  });

  test("prefix patterns allow matching tables, and the deny list wins", async () => {
    const { call } = await connect(
      { "/api/now/table/cmdb_ci_server": [{ name: "web01" }] },
      { SN_ALLOWED_TABLES: "cmdb_ci_*", SN_DENIED_TABLES: "cmdb_ci_secret" },
    );
    expect((await call("sn_query", { table: "cmdb_ci_server", fields: ["name"] })).isError).toBe(false);
    expect((await call("sn_query", { table: "cmdb_ci_secret" })).isError).toBe(true);
    expect((await call("sn_query", { table: "incident" })).isError).toBe(true);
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

describe("dot-walking (S1)", () => {
  const routes = { ...metadataRoutes, "/api/now/table/incident": [{ number: "INC1" }] };

  test("is refused when it walks into a table outside the allowlist", async () => {
    const { call, calls } = await connect(routes, { SN_ALLOWED_TABLES: "incident" });
    const res = await call("sn_query", { table: "incident", fields: ["number", "caller_id.email"] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain('dot-walks into table "sys_user"');
    expect(dataCalls(calls)).toHaveLength(0);
  });

  test("is checked in the encoded query, order_by and group_by too", async () => {
    const { call } = await connect(
      { ...routes, "/api/now/stats/incident": { stats: { count: "1" } } },
      { SN_ALLOWED_TABLES: "incident" },
    );
    expect((await call("sn_query", { table: "incident", fields: ["number"], query: "active=true^caller_id.emailSTARTSWITHa" })).isError).toBe(true);
    expect((await call("sn_query", { table: "incident", fields: ["number"], query: "active=true^ORcaller_id.name=x" })).isError).toBe(true);
    expect((await call("sn_query", { table: "incident", fields: ["number"], query: "ORDERBYcaller_id.email" })).isError).toBe(true);
    expect((await call("sn_query", { table: "incident", fields: ["number"], order_by: "caller_id.email" })).isError).toBe(true);
    expect((await call("sn_aggregate", { table: "incident", group_by: ["assigned_to.department"] })).isError).toBe(true);
    expect((await call("sn_aggregate", { table: "incident", query: "assigned_toSAMEAScaller_id.manager" })).isError).toBe(true);
  });

  test("is allowed when every hop lands on an allowed table", async () => {
    const { call, calls } = await connect(routes, { SN_ALLOWED_TABLES: "incident,sys_user" });
    const res = await call("sn_query", { table: "incident", fields: ["number", "caller_id.manager.email"], query: "caller_id.name=Abel" });
    expect(res.isError).toBe(false);
    expect(dataCalls(calls)[0]!.params.sysparm_fields).toBe("number,caller_id.manager.email");
  });

  test("rejects unknown fields and non-reference hops", async () => {
    const { call } = await connect(routes, { SN_ALLOWED_TABLES: "incident,sys_user" });
    expect((await call("sn_query", { table: "incident", fields: ["nope.name"] })).text).toContain('"nope" is not a field on incident');
    expect((await call("sn_query", { table: "incident", fields: ["short_description.x"] })).text).toContain("not a reference field");
  });

  test("rejects related-list queries when restricted", async () => {
    const { call } = await connect(routes, { SN_ALLOWED_TABLES: "incident" });
    const res = await call("sn_query", { table: "incident", fields: ["number"], query: "RLQUERYsys_user_grmember.user,>=1^ENDRLQUERY" });
    expect(res.text).toContain("RLQUERY");
  });

  test("costs no metadata lookups when no restrictions are configured", async () => {
    const { call, calls } = await connect(routes);
    await call("sn_query", { table: "incident", fields: ["caller_id.email"], query: "caller_id.name=x" });
    expect(calls).toHaveLength(1);
  });
});

describe("javascript: in queries (S2)", () => {
  const routes = { "/api/now/table/incident": [] };

  test("allows current-user and date helpers", async () => {
    const { call } = await connect(routes);
    for (const query of [
      "assigned_to=javascript:gs.getUserID()",
      "assignment_groupINjavascript:gs.getUser().getMyGroups()",
      "opened_at>=javascript:gs.daysAgoStart(7)",
      "sys_created_onONLast 30 days@javascript:gs.beginningOfLast30Days()@javascript:gs.endOfLast30Days()",
      "opened_at>javascript:gs.dateGenerate('2026-01-01','00:00:00')",
    ]) {
      expect((await call("sn_query", { table: "incident", fields: ["number"], query })).isError).toBe(false);
    }
  });

  test("rejects anything else", async () => {
    const { call, calls } = await connect(routes);
    for (const query of [
      "short_description=javascript:gs.getProperty('glide.secret')",
      "sys_id=javascript:new GlideRecord('sys_user').query()",
      "sys_idINjavascript:gs.getUserID()^^gs.log('x')",
      "sys_id=JavaScript:eval('1')",
    ]) {
      const res = await call("sn_query", { table: "incident", fields: ["number"], query });
      expect(res.isError).toBe(true);
      expect(res.text).toContain("not allowed in queries");
    }
    expect(calls).toHaveLength(0);
  });
});

describe("denied fields (S3)", () => {
  const env = { SN_ALLOWED_TABLES: "incident,sys_user", SN_DENIED_FIELDS: "sys_user.mobile_phone,*.u_ssn,task.work_notes" };

  test("are refused in fields, dot-walks and queries", async () => {
    const { call } = await connect(metadataRoutes, env);
    expect((await call("sn_query", { table: "sys_user", fields: ["mobile_phone"] })).text).toContain("SN_DENIED_FIELDS");
    expect((await call("sn_query", { table: "incident", fields: ["caller_id.mobile_phone"] })).isError).toBe(true);
    expect((await call("sn_query", { table: "incident", fields: ["number"], query: "u_ssn=1" })).isError).toBe(true);
    // task.work_notes covers incident, which extends task
    expect((await call("sn_query", { table: "incident", fields: ["work_notes"] })).isError).toBe(true);
  });

  test("are stripped from records and hidden by sn_describe_table", async () => {
    const { call } = await connect(
      { ...metadataRoutes, "/api/now/table/sys_user": [{ sys_id: SYS_ID, name: "Abel", mobile_phone: "555" }] },
      env,
    );
    const res = await call("sn_query", { table: "sys_user" });
    expect(res.json.records).toEqual([{ sys_id: SYS_ID, name: "Abel" }]);
    const described = await call("sn_describe_table", { table: "sys_user" });
    expect(described.json.fields.map((f: any) => f.name)).not.toContain("mobile_phone");
  });
});

describe("sn_find_tables", () => {
  test("restricts the search to allowed tables", async () => {
    const { call, calls } = await connect({ "/api/now/table/sys_db_object": sysDbObjectHandler }, { SN_ALLOWED_TABLES: "incident" });
    const res = await call("sn_find_tables", { search: "inc" });
    expect(res.json).toEqual([{ name: "incident", label: "Incident", extends: "task" }]);
    expect(calls[0]!.params.sysparm_query).toBe("nameINincident^nameLIKEinc^ORlabelLIKEinc^ORDERBYname");
  });

  test("turns prefix patterns into STARTSWITH conditions", async () => {
    const { call, calls } = await connect({ "/api/now/table/sys_db_object": sysDbObjectHandler }, { SN_ALLOWED_TABLES: "incident,cmdb_ci_*" });
    await call("sn_find_tables", { search: "ser" });
    expect(calls[0]!.params.sysparm_query).toBe("nameINincident^ORnameSTARTSWITHcmdb_ci_^nameLIKEser^ORlabelLIKEser^ORDERBYname");
  });
});

describe("sn_describe_table", () => {
  test("walks the hierarchy and lets child fields override parent fields", async () => {
    const { call, calls } = await connect(metadataRoutes);
    const res = await call("sn_describe_table", { table: "incident", search: "state" });
    expect(res.json).toEqual({
      table: "incident",
      hierarchy: ["incident", "task"],
      total: 1,
      fields: [{ name: "state", label: "Incident state", type: "integer", mandatory: true, definedOn: "incident" }],
    });
    expect(calls.at(-1)!.params.sysparm_query).toStartWith("nameINincident,task^");
  });

  test("filters by label, own fields and type", async () => {
    const { call } = await connect(metadataRoutes);
    expect((await call("sn_describe_table", { table: "incident", search: "resolution" })).json.fields.map((f: any) => f.name)).toEqual(["close_notes"]);
    expect((await call("sn_describe_table", { table: "incident", include_inherited: false })).json.fields.map((f: any) => f.name)).toEqual([
      "caller_id",
      "state",
      "u_ssn",
    ]);
    expect((await call("sn_describe_table", { table: "incident", types: ["reference"] })).json.total).toBe(3);
  });

  test("explains an unknown table", async () => {
    const { call } = await connect(metadataRoutes);
    const res = await call("sn_describe_table", { table: "nope" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("sn_find_tables");
  });
});

describe("sn_get_choices", () => {
  const choices: Handler = ({ params }) => ({
    body: {
      result: params.sysparm_query!.startsWith("name=task^")
        ? [
            { value: "1", label: "Nouveau", language: "fr" },
            { value: "1", label: "New", language: "en" },
            { value: "2", label: "In Progress", language: "en" },
          ]
        : [],
    },
  });

  test("falls back to the parent table and prefers English by default", async () => {
    const { call } = await connect({ ...metadataRoutes, "/api/now/table/sys_choice": choices });
    const res = await call("sn_get_choices", { table: "incident", field: "state" });
    expect(res.json).toEqual({
      definedOn: "task",
      choices: [
        { value: "1", label: "New" },
        { value: "2", label: "In Progress" },
      ],
    });
  });

  test("uses the user's preferred language", async () => {
    const { call } = await connect({
      ...metadataRoutes,
      "/api/now/table/sys_choice": choices,
      "/api/now/table/sys_user": [{ preferred_language: "fr" }],
    });
    const res = await call("sn_get_choices", { table: "incident", field: "state" });
    expect(res.json.choices[0]).toEqual({ value: "1", label: "Nouveau" });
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

  test("returns a default field set when no fields are given", async () => {
    const { call, calls } = await connect({ "/api/now/table/incident": [] });
    const res = await call("sn_query", { table: "incident" });
    expect(res.json.note).toContain("default set");
    expect(calls[0]!.params.sysparm_fields).toBe("sys_id,number,name,short_description,state,priority,assigned_to,sys_updated_on");
  });

  test("appends order_by and truncates long text", async () => {
    const { call, calls } = await connect({ "/api/now/table/incident": [{ description: "x".repeat(3000) }] });
    const res = await call("sn_query", { table: "incident", fields: ["description"], query: "active=true", order_by: "sys_updated_on", order_desc: true });
    expect(calls[0]!.params.sysparm_query).toBe("active=true^ORDERBYDESCsys_updated_on");
    expect(res.json.records[0].description).toEndWith("…[truncated]");
    expect(res.json.records[0].description.length).toBeLessThan(2100);
  });

  test("returns ServiceNow errors as tool errors with a hint", async () => {
    const { call } = await connect({
      "/api/now/table/incident": () => ({ status: 403, body: { error: { message: "Insufficient rights" } } }),
    });
    const res = await call("sn_query", { table: "incident" });
    expect(res.isError).toBe(true);
    expect(res.text).toStartWith("ServiceNow 403: Insufficient rights. ");
    expect(res.text).toContain("ACLs");
  });
});

describe("sn_get_record", () => {
  test("fetches by sys_id", async () => {
    const { call, calls } = await connect({ [`/api/now/table/incident/${SYS_ID}`]: { number: "INC1" } });
    const res = await call("sn_get_record", { table: "incident", sys_id: SYS_ID, fields: ["number"] });
    expect(res.json).toEqual({ table: "incident", record: { number: "INC1" } });
    expect(calls[0]!.params.sysparm_fields).toBe("number");
  });

  test("fetches by number in one call, inferring the table from sys_number", async () => {
    const { call, calls } = await connect({
      "/api/now/table/sys_number": [{ category: "incident" }],
      "/api/now/table/incident": [{ sys_id: SYS_ID, number: "INC0010023" }],
    });
    const res = await call("sn_get_record", { number: "inc0010023", fields: ["number"] });
    expect(res.json).toEqual({ table: "incident", record: { sys_id: SYS_ID, number: "INC0010023" } });
    expect(calls[0]!.params.sysparm_query).toBe("prefix=INC");
    expect(calls[1]!.params).toMatchObject({ sysparm_query: "number=INC0010023", sysparm_fields: "sys_id,number" });
  });

  test("falls back to well-known prefixes when sys_number can't be read", async () => {
    const { call } = await connect({
      "/api/now/table/sys_number": () => ({ status: 403, body: { error: { message: "denied" } } }),
      "/api/now/table/change_request": [{ sys_id: SYS_ID, number: "CHG0030001" }],
    });
    expect((await call("sn_get_record", { number: "CHG0030001" })).json.table).toBe("change_request");
  });

  test("refuses numbers whose table isn't allowed", async () => {
    const { call } = await connect({ "/api/now/table/sys_number": [{ category: "incident" }] }, { SN_ALLOWED_TABLES: "kb_knowledge" });
    expect((await call("sn_get_record", { number: "INC0010023" })).text).toContain("belong to incident, which is not allowed");
  });

  test("needs exactly one of sys_id or number", async () => {
    const { call } = await connect({});
    expect((await call("sn_get_record", { table: "incident" })).text).toContain("exactly one");
    expect((await call("sn_get_record", { sys_id: SYS_ID })).text).toContain("table is required");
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
    const all = await call("sn_aggregate", { table: "incident", group_by: ["priority"], display_value: "all" });
    expect(all.json.groups[0].priority).toEqual({ value: "1", display_value: "1 - Critical" });
  });

  test("avg/min and having", async () => {
    const { call, calls } = await connect({
      "/api/now/stats/incident": { stats: { count: "5", avg: { reassignment_count: "1.4" }, min: { opened_at: "2026-01-02 03:04:05" } } },
    });
    const res = await call("sn_aggregate", {
      table: "incident",
      avg_fields: ["reassignment_count"],
      min_fields: ["opened_at"],
      having: { aggregate: "count", field: "sys_id", operator: ">", value: 2 },
    });
    expect(res.json).toEqual({ count: 5, avg: { reassignment_count: 1.4 }, min: { opened_at: "2026-01-02 03:04:05" } });
    expect(calls[0]!.params).toMatchObject({
      sysparm_avg_fields: "reassignment_count",
      sysparm_min_fields: "opened_at",
      sysparm_having: "count^sys_id^>^2",
    });
  });
});

describe("sn_whoami", () => {
  test("returns the current user with sys_id and groups", async () => {
    const user = { sys_id: SYS_ID, user_name: "abel.tuter", name: "Abel Tuter" };
    const { call, calls } = await connect({
      "/api/now/table/sys_user": [user],
      "/api/now/table/sys_user_grmember": [{ group: SYS_ID2, "group.name": "Service Desk" }],
    });
    expect((await call("sn_whoami")).json).toEqual({ ...user, groups: [{ sys_id: SYS_ID2, name: "Service Desk" }] });
    expect(calls[0]!.params.sysparm_query).toBe("sys_id=javascript:gs.getUserID()");
    expect(calls[0]!.params.sysparm_fields).toStartWith("sys_id,");
  });

  test("still answers when groups can't be read", async () => {
    const { call } = await connect({ "/api/now/table/sys_user": [{ user_name: "abel.tuter" }] });
    expect((await call("sn_whoami")).json).toMatchObject({ user_name: "abel.tuter", groups: null });
  });
});

describe("sn_search_knowledge", () => {
  test("uses the Knowledge API", async () => {
    const { call, calls } = await connect({
      "/api/sn_km_api/knowledge/articles": {
        meta: { count: 1 },
        articles: [{ id: SYS_ID, number: "KB0000012", title: "Reset VPN", snippet: "To <B>reset</B> your VPN&nbsp;password…" }],
      },
    });
    const res = await call("sn_search_knowledge", { query: "reset vpn" });
    expect(res.json).toEqual({
      source: "knowledge_api",
      articles: [
        {
          number: "KB0000012",
          title: "Reset VPN",
          snippet: "To reset your VPN password…",
          sys_id: SYS_ID,
          link: "https://dev1.service-now.com/kb_view.do?sysparm_article=KB0000012",
        },
      ],
    });
    expect(calls[0]!.params).toMatchObject({ query: "reset vpn", limit: "5" });
  });

  test("falls back to a table text search when the API is missing", async () => {
    const { call, calls } = await connect({
      "/api/now/table/kb_knowledge": [{ sys_id: SYS_ID, number: "KB1", short_description: "Reset VPN", text: "<p>Steps</p>" }],
    });
    const res = await call("sn_search_knowledge", { query: "reset vpn" });
    expect(res.json.source).toBe("table");
    expect(res.json.articles[0]).toMatchObject({ number: "KB1", title: "Reset VPN", snippet: "Steps" });
    expect(calls[1]!.params.sysparm_query).toBe("123TEXTQUERY321=reset vpn^workflow_state=published^active=true");
  });

  test("rejects query text that could inject conditions", async () => {
    const { call } = await connect({});
    expect((await call("sn_search_knowledge", { query: "vpn^active=false" })).isError).toBe(true);
  });
});

describe("sn_get_journal", () => {
  test("lists comments and work notes newest first", async () => {
    const { call, calls } = await connect({
      "/api/now/table/sys_number": [{ category: "incident" }],
      "/api/now/table/incident": [{ sys_id: SYS_ID, number: "INC1" }],
      "/api/now/table/sys_journal_field": [
        { element: "work_notes", value: "Rebooted", sys_created_by: "beth", sys_created_on: "2026-12-01 10:00:00" },
        { element: "comments", value: "Still down", sys_created_by: "abel", sys_created_on: "2026-12-01 09:00:00" },
      ],
    });
    const res = await call("sn_get_journal", { number: "INC1000" });
    expect(res.json).toEqual({
      table: "incident",
      sys_id: SYS_ID,
      number: "INC1",
      entries: [
        { type: "work_note", at: "2026-12-01 10:00:00", by: "beth", text: "Rebooted" },
        { type: "comment", at: "2026-12-01 09:00:00", by: "abel", text: "Still down" },
      ],
    });
    expect(calls.at(-1)!.params.sysparm_query).toBe(`element_id=${SYS_ID}^elementINcomments,work_notes^ORDERBYDESCsys_created_on`);
  });

  test("falls back to the record's journal text when sys_journal_field is off-limits", async () => {
    const { call } = await connect({
      "/api/now/table/sys_journal_field": () => ({ status: 403, body: { error: { message: "denied" } } }),
      [`/api/now/table/incident/${SYS_ID}`]: { comments: "2026-12-01 - Abel (Additional comments)\nStill down" },
    });
    const res = await call("sn_get_journal", { table: "incident", sys_id: SYS_ID, type: "comments" });
    expect(res.json).toMatchObject({ format: "text", comments: expect.stringContaining("Still down") });
  });
});

describe("write tools", () => {
  const writeEnv = { SN_READ_ONLY: "false", SN_WRITABLE_TABLES: "incident" };

  test("create validates fields, POSTs the values and returns a short summary", async () => {
    const { call, calls } = await connect(
      {
        ...metadataRoutes,
        "POST /api/now/table/incident": {
          sys_id: { value: SYS_ID, display_value: SYS_ID },
          number: { value: "INC9", display_value: "INC9" },
          short_description: { value: "VPN down", display_value: "VPN down" },
          state: { value: "2", display_value: "In Progress" },
        },
      },
      writeEnv,
    );
    const res = await call("sn_create_record", { table: "incident", values: { short_description: "VPN down", state: 2 } });
    expect(res.json).toEqual({ table: "incident", sys_id: SYS_ID, number: "INC9", values: { short_description: "VPN down", state: "In Progress" } });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ short_description: "VPN down", state: 2 });
    expect(post.params.sysparm_fields).toBe("sys_id,number,short_description,state");
  });

  test("refuses unknown and read-only fields without writing", async () => {
    const { call, calls } = await connect(metadataRoutes, writeEnv);
    const res = await call("sn_create_record", { table: "incident", values: { short_desc: "x", number: "INC1" } });
    expect(res.text).toContain("not fields on incident: short_desc");
    expect(res.text).toContain("read-only: number");
    expect(calls.some((c) => c.method !== "GET")).toBe(false);
  });

  test("refuses tables that aren't writable", async () => {
    const { call, calls } = await connect(metadataRoutes, { ...writeEnv, SN_ALLOWED_TABLES: "incident,problem" });
    const res = await call("sn_update_record", { table: "problem", sys_id: SYS_ID, values: { state: 3 } });
    expect(res.text).toContain('Table "problem" is not writable');
    expect(calls).toHaveLength(0);
  });

  test("update PATCHes the record", async () => {
    const { call, calls } = await connect({ ...metadataRoutes, [`PATCH /api/now/table/incident/${SYS_ID}`]: { number: "INC9" } }, writeEnv);
    const res = await call("sn_update_record", { table: "incident", sys_id: SYS_ID, values: { work_notes: "checked" } });
    expect(res.json).toMatchObject({ table: "incident", sys_id: SYS_ID, number: "INC9" });
    expect(calls.at(-1)!.method).toBe("PATCH");
  });

  test("rejects empty values and dot-walked keys", async () => {
    const { call, calls } = await connect({}, writeEnv);
    expect((await call("sn_create_record", { table: "incident", values: {} })).isError).toBe(true);
    expect((await call("sn_create_record", { table: "incident", values: { "caller_id.email": "x" } })).isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("sn_add_comment / sn_add_work_note", () => {
  const env = { SN_READ_ONLY: "false", SN_WRITE_TOOLS: "comments" };

  test("adds a comment by number", async () => {
    const { call, calls } = await connect(
      {
        ...metadataRoutes,
        "/api/now/table/sys_number": [{ category: "incident" }],
        "/api/now/table/incident": [{ sys_id: SYS_ID, number: "INC1" }],
        [`PATCH /api/now/table/incident/${SYS_ID}`]: { sys_id: SYS_ID, number: "INC1" },
      },
      env,
    );
    const res = await call("sn_add_comment", { number: "INC0000001", text: "We're on it" });
    expect(res.json).toEqual({ table: "incident", sys_id: SYS_ID, number: "INC1", added: "comment" });
    expect(calls.at(-1)!.body).toEqual({ comments: "We're on it" });
  });

  test("only works on task tables", async () => {
    const { call, calls } = await connect(metadataRoutes, env);
    const res = await call("sn_add_work_note", { table: "sys_user", sys_id: SYS_ID, text: "x" });
    expect(res.text).toContain("not a task table");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
});

describe("approvals", () => {
  const row = (table: string) => ({
    sys_id: { value: SYS_ID, display_value: SYS_ID },
    state: { value: "requested", display_value: "Requested" },
    sys_created_on: { value: "2026-12-01 10:00:00", display_value: "2026-12-01 10:00:00" },
    due_date: { value: "", display_value: "" },
    source_table: { value: table, display_value: table },
    sysapproval: { value: SYS_ID2, display_value: "RITM0010001" },
    "sysapproval.number": { value: "RITM0010001", display_value: "RITM0010001" },
    "sysapproval.short_description": { value: "New laptop", display_value: "New laptop" },
  });

  test("sn_my_approvals lists the user's pending approvals", async () => {
    const { call, calls } = await connect({ "/api/now/table/sysapproval_approver": [row("sc_req_item")] });
    const res = await call("sn_my_approvals");
    expect(res.json).toEqual([
      {
        approval_sys_id: SYS_ID,
        state: "requested",
        requested_on: "2026-12-01 10:00:00",
        item: { table: "sc_req_item", number: "RITM0010001", short_description: "New laptop" },
      },
    ]);
    expect(calls[0]!.params.sysparm_query).toBe("approver=javascript:gs.getUserID()^state=requested^ORDERBYDESCsys_created_on");
  });

  test("hides the description of items in tables that aren't allowed", async () => {
    const { call } = await connect(
      { "/api/now/table/sysapproval_approver": [row("sc_req_item")] },
      { SN_ALLOWED_TABLES: "sysapproval_approver" },
    );
    expect((await call("sn_my_approvals")).json[0].item).toEqual({ table: "sc_req_item", number: "RITM0010001" });
  });

  const env = { SN_READ_ONLY: "false", SN_WRITE_TOOLS: "approvals" };

  test("sn_approve finds the user's own pending approval by number and approves it", async () => {
    const { call, calls } = await connect(
      {
        "/api/now/table/sysapproval_approver": [row("sc_req_item")],
        [`PATCH /api/now/table/sysapproval_approver/${SYS_ID}`]: { sys_id: SYS_ID, state: "approved" },
      },
      env,
    );
    const res = await call("sn_approve", { number: "RITM0010001" });
    expect(res.json).toMatchObject({ approval_sys_id: SYS_ID, state: "approved", item: { number: "RITM0010001" } });
    expect(calls[0]!.params.sysparm_query).toBe("approver=javascript:gs.getUserID()^state=requested^sysapproval.number=RITM0010001");
    expect(calls[1]!.body).toEqual({ state: "approved" });
  });

  test("sn_reject requires a comment and refuses approvals that aren't the user's", async () => {
    const { call, calls } = await connect({ "/api/now/table/sysapproval_approver": [] }, env);
    expect((await call("sn_reject", { approval_sys_id: SYS_ID })).isError).toBe(true);
    const res = await call("sn_reject", { approval_sys_id: SYS_ID, comment: "Over budget" });
    expect(res.text).toContain("No pending approval for the current user");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
  });
});
