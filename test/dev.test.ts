import { beforeEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.ts";
import { PROFILES } from "../src/profiles.ts";
import { makeClient } from "../src/servicenow.ts";
import { createServer } from "../src/tools/index.ts";
import { formatRunLog, formatTestPlan } from "../src/tools/development/story.ts";
import { dbObjects, dictionary, metadataRoutes, mockServiceNow, type Handler, type RecordedCall } from "./mock-servicenow.ts";

// ---------------------------------------------------------------------------
// A tiny in-memory Table API: enough encoded-query support for the dev tools.

type Rec = Record<string, string>;
const ME = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SCOPE_HR = "11111111111111111111111111111111";
const STORY = "22222222222222222222222222222222";
const US_HR = "33333333333333333333333333333333";
const US_DEFAULT = "44444444444444444444444444444444";
const US_PARENT = "55555555555555555555555555555555";
const US_GLOBAL = "66666666666666666666666666666666";

/** Reference fields, for dot-walking in queries and sysparm_fields. */
const REFS: Record<string, string> = { update_set: "sys_update_set", application: "sys_scope", parent: "sys_update_set", sys_scope: "sys_scope" };

let db: Record<string, Rec[]>;
let nextId: number;
/** Set to simulate the platform capturing a change in another update set. */
let captureInto: string | undefined;

function seed() {
  nextId = 1;
  attachments.length = 0;
  captureInto = undefined;
  db = {
    sys_user: [{ sys_id: ME, user_name: "dev.user", name: "Dev User" }],
    sys_scope: [
      { sys_id: "global", scope: "global", name: "Global" },
      { sys_id: SCOPE_HR, scope: "x_acme_hr", name: "Acme HR" },
    ],
    rm_story: [
      {
        sys_id: STORY,
        number: "STRY0010001",
        short_description: "Auto-assign onboarding tasks",
        description: "As an HR manager I want onboarding tasks assigned automatically.",
        acceptance_criteria: "1. Tasks are assigned to the location's HR group",
        state: "1",
      },
    ],
    rm_scrum_task: [],
    sys_update_set: [
      { sys_id: US_HR, name: "STRY0010001 - x_acme_hr - Assignment", state: "in progress", application: SCOPE_HR, parent: "", is_default: "false" },
      { sys_id: US_DEFAULT, name: "Default", state: "in progress", application: SCOPE_HR, parent: "", is_default: "true" },
      { sys_id: US_PARENT, name: "STRY0010001 - Batch - Onboarding", state: "in progress", application: "global", parent: "", is_default: "false" },
      { sys_id: US_GLOBAL, name: "STRY0010001 - Global - Menu", state: "in progress", application: "global", parent: "", is_default: "false" },
    ],
    sys_update_xml: [],
    sys_user_preference: [],
    sys_choice: [],
    sys_script: [],
    sp_theme: [],
    sys_journal_field: [],
  };
}

function lookup(table: string, rec: Rec, path: string): string {
  const [head, ...rest] = path.split(".");
  const v = rec[head!] ?? "";
  if (!rest.length) return v;
  const refTable = REFS[head!];
  const target = refTable && db[refTable]?.find((r) => r.sys_id === v);
  return target ? lookup(refTable!, target, rest.join(".")) : "";
}

function matches(table: string, rec: Rec, query: string): boolean {
  for (const raw of query.split("^")) {
    if (!raw || raw.startsWith("ORDERBY")) continue;
    const cond = raw.replaceAll("javascript:gs.getUserID()", ME);
    const m = /^([a-z0-9_.]+?)(IN|LIKE|ENDSWITH|ISNOTEMPTY|ISEMPTY|!=|=)(.*)$/.exec(cond);
    if (!m) continue;
    const [, field, op, value] = m;
    const actual = lookup(table, rec, field!);
    const ok =
      op === "=" ? actual === value
      : op === "!=" ? actual !== value
      : op === "IN" ? value!.split(",").includes(actual)
      : op === "LIKE" ? actual.includes(value!)
      : op === "ENDSWITH" ? actual.endsWith(value!)
      : op === "ISEMPTY" ? actual === ""
      : actual !== "";
    if (!ok) return false;
  }
  return true;
}

function project(table: string, rec: Rec, fields: string | undefined, displayAll: boolean) {
  const names = fields ? fields.split(",") : Object.keys(rec);
  return Object.fromEntries(
    names.map((f) => {
      const v = lookup(table, rec, f);
      return [f, displayAll ? { value: v, display_value: v } : v];
    }),
  );
}

/** Tables whose records the mock captures in the current update set, like application files. */
const METADATA = new Set(["sys_script", "sp_theme"]);

/** Records a customer update in the current user's current update set (replacing an earlier one for the record). */
function capture(table: string, rec: Rec, action: string) {
  const us = captureInto ?? db.sys_user_preference!.find((p) => p.name === "sys_update_set")?.value ?? "";
  const name = `${table}_${rec.sys_id}`;
  db.sys_update_xml = db.sys_update_xml!.filter((x) => x.name !== name);
  db.sys_update_xml!.push({ sys_id: `x${rec.sys_id!.slice(1)}`, name, type: table, target_name: rec.name ?? "", action, application: rec.sys_scope ?? "global", update_set: us, sys_updated_by: "dev.user" });
}

/** The Attachment API: metadata, file download and upload. */
interface Attachment {
  sys_id: string;
  file_name: string;
  table_name: string;
  table_sys_id: string;
  content_type: string;
  size_bytes: string;
  data?: Uint8Array;
}
const attachments: Attachment[] = [];
const attachmentHandler: Handler = (call) => {
  if (call.method === "POST" && call.path === "/api/now/attachment/file") {
    const rec = { sys_id: String(nextId++).padStart(32, "a"), file_name: call.params.file_name!, table_name: call.params.table_name!, table_sys_id: call.params.table_sys_id!, content_type: call.headers.get("content-type") ?? "", size_bytes: String((call.body as Uint8Array).length), data: call.body as Uint8Array };
    attachments.push(rec);
    return { status: 201, body: { result: { ...rec, data: undefined } } };
  }
  const m = /^\/api\/now\/attachment\/([0-9a-z]{32})(\/file)?$/.exec(call.path);
  const rec = m && attachments.find((a) => a.sys_id === m[1]);
  if (!rec) return undefined;
  if (m![2]) return { body: rec.data!, headers: { "content-type": rec.content_type } };
  return { body: { result: { ...rec, data: undefined } } };
};

const tableHandler: Handler = (call: RecordedCall) => {
  const m = /^\/api\/now\/table\/([a-z0-9_]+)(?:\/([0-9a-z]+))?$/.exec(call.path);
  if (!m) return undefined;
  const [, table, id] = m;
  if (table === "sys_db_object" || table === "sys_dictionary") return undefined;
  const rows = (db[table!] ??= []);
  const displayAll = call.params.sysparm_display_value === "all";
  if (call.method === "POST") {
    const rec: Rec = { sys_id: String(nextId++).padStart(32, "f"), ...Object.fromEntries(Object.entries(call.body as object).map(([k, v]) => [k, String(v)])) };
    // Like ServiceNow: a new update set gets the session's current application, whatever the body says.
    if (table === "sys_update_set") rec.application = db.sys_user_preference!.find((p) => p.name === "apps.current_app")?.value ?? "global";
    if (table === "rm_scrum_task") rec.number = `STSK00${String(rows.length + 1).padStart(5, "0")}`;
    if (METADATA.has(table!)) {
      const pref = db.sys_user_preference!.find((p) => p.name === "apps.current_app");
      rec.sys_scope = pref?.value ?? "global";
      rec.sys_name = rec.name ?? "";
      capture(table!, rec, "INSERT_OR_UPDATE");
    }
    rows.push(rec);
    return { status: 201, body: { result: project(table!, rec, call.params.sysparm_fields, displayAll) } };
  }
  if (call.method === "DELETE") {
    const i = rows.findIndex((r) => r.sys_id === id);
    if (i < 0) return undefined;
    const [rec] = rows.splice(i, 1);
    if (METADATA.has(table!)) capture(table!, rec!, "DELETE");
    return { status: 204, body: null };
  }
  if (call.method === "PATCH") {
    const rec = rows.find((r) => r.sys_id === id);
    if (!rec) return undefined;
    for (const [k, v] of Object.entries(call.body as object)) rec[k] = String(v);
    if (METADATA.has(table!) && table !== "sys_update_xml") capture(table!, rec, "INSERT_OR_UPDATE");
    return { body: { result: project(table!, rec, call.params.sysparm_fields, displayAll) } };
  }
  if (id) {
    const rec = rows.find((r) => r.sys_id === id);
    return rec ? { body: { result: project(table!, rec, call.params.sysparm_fields, displayAll) } } : undefined;
  }
  const q = call.params.sysparm_query ?? "";
  const limit = Number(call.params.sysparm_limit ?? 100);
  const out = rows.filter((r) => matches(table!, r, q)).slice(0, limit);
  return { body: { result: out.map((r) => project(table!, r, call.params.sysparm_fields, displayAll)) } };
};

/** Answers metadata lookups from the shared mock, and everything else from `db`. */
const routes = new Proxy(
  {},
  {
    get: (_t, key: string) => {
      const path = key.replace(/^[A-Z]+ /, "");
      if (path in metadataRoutes) return (metadataRoutes as Record<string, Handler>)[path];
      if (path.startsWith("/api/now/attachment")) return attachmentHandler;
      return path.startsWith("/api/now/table/") ? tableHandler : undefined;
    },
  },
) as Record<string, Handler>;

dbObjects.rm_scrum_task = { name: "rm_scrum_task", label: "Scrum task", "super_class.name": "task" };
dbObjects.sys_metadata = { name: "sys_metadata", label: "Application File", "super_class.name": "" };
dbObjects.sys_script = { name: "sys_script", label: "Business Rule", "super_class.name": "sys_metadata" };
dbObjects.sp_theme = { name: "sp_theme", label: "Theme", "super_class.name": "sys_metadata" };
dbObjects.cmn_location = { name: "cmn_location", label: "Location", "super_class.name": "" };

// The dictionary rows the write checks need for sys_script.
dictionary.push(
  { name: "sys_script", element: "name", column_label: "Name", "internal_type.name": "string", "reference.name": "", mandatory: "false", read_only: "false" },
  { name: "sys_script", element: "collection", column_label: "Table", "internal_type.name": "table_name", "reference.name": "", mandatory: "false", read_only: "false" },
  { name: "sys_script", element: "script", column_label: "Script", "internal_type.name": "script", "reference.name": "", mandatory: "false", read_only: "false" },
  { name: "sys_script", element: "sys_scope", column_label: "Application", "internal_type.name": "reference", "reference.name": "sys_scope", mandatory: "false", read_only: "false" },
  { name: "sp_theme", element: "name", column_label: "Name", "internal_type.name": "string", "reference.name": "", mandatory: "false", read_only: "false" },
  { name: "sp_theme", element: "css_variables", column_label: "CSS variables", "internal_type.name": "css", "reference.name": "", mandatory: "false", read_only: "false" },
  { name: "sp_theme", element: "logo", column_label: "Logo", "internal_type.name": "user_image", "reference.name": "", mandatory: "false", read_only: "false" },
  { name: "cmn_location", element: "name", column_label: "Name", "internal_type.name": "string", "reference.name": "", mandatory: "false", read_only: "false" },
);

async function connect(env: Record<string, string> = { SN_READ_ONLY: "false", SN_WRITE_TOOLS: "development" }, profile: "dev" | "default" = "dev") {
  const mock = mockServiceNow(routes);
  const config = loadConfig({ SN_INSTANCE: "dev1", SN_USER: "u", SN_PASSWORD: "p", ...env });
  const server = createServer(makeClient(config.baseUrl, "Bearer t", mock.fetch, { sleep: async () => {} }), config, { profile });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res: any = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    return { isError: Boolean(res.isError), text, json: res.isError ? undefined : JSON.parse(text) };
  };
  const listTools = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  return { call, calls: mock.calls, listTools };
}

const pref = (name: string) => db.sys_user_preference!.find((p) => p.name === name)?.value;
const setPrefs = (values: Record<string, string>) => {
  for (const [name, value] of Object.entries(values)) db.sys_user_preference!.push({ sys_id: String(nextId++).padStart(32, "e"), user: ME, name, value });
};

beforeEach(seed);

// ---------------------------------------------------------------------------

describe("registration", () => {
  test("the dev profile registers the whole toolkit when the development group is on", async () => {
    const { listTools } = await connect();
    expect(await listTools()).toEqual([...PROFILES.dev.tools!].sort());
  });

  test("read-only: only the read tools of the toolkit", async () => {
    const tools = await (await connect({})).listTools();
    expect(tools.filter((t) => t.startsWith("sn_dev_")).sort()).toEqual(["sn_dev_context", "sn_dev_get_story", "sn_dev_review_update_set"]);
  });

  test("the default profile never serves the toolkit", async () => {
    const tools = await (await connect({ SN_READ_ONLY: "false", SN_WRITE_TOOLS: "development" }, "default")).listTools();
    expect(tools.some((t) => t.startsWith("sn_dev_"))).toBe(false);
  });

  test("the toolkit needs rm_story and sys_update_set in the allowlist", async () => {
    const tools = await (await connect({ SN_ALLOWED_TABLES: "incident", SN_READ_ONLY: "false", SN_WRITE_TOOLS: "development" })).listTools();
    expect(tools.some((t) => t.startsWith("sn_dev_"))).toBe(false);
  });
});

describe("sn_dev_get_story", () => {
  test("returns requirements, tasks and the story's update sets", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_get_story", { story: "stry0010001" });
    expect(res.isError).toBe(false);
    expect(res.json.story.acceptance_criteria).toContain("location's HR group");
    expect(res.json.update_sets.map((u: any) => u.name)).toContain("STRY0010001 - x_acme_hr - Assignment");
    expect(res.json.next_steps).toContain("sn_dev_create_scrum_tasks");
  });

  test("unknown story is an input error", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_get_story", { story: "STRY0099999" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("No story STRY0099999");
  });
});

describe("scrum tasks", () => {
  test("creates tasks under the story, assigned to me, skipping duplicates", async () => {
    const { call } = await connect();
    const tasks = [
      { short_description: "Analyse assignment rules", type: "analysis" },
      { short_description: "Business rule: assign onboarding task", type: "coding", planned_hours: 3 },
    ];
    const first = await call("sn_dev_create_scrum_tasks", { story: "STRY0010001", tasks });
    expect(first.isError).toBe(false);
    expect(first.json.created).toHaveLength(2);
    const stored = db.rm_scrum_task!;
    expect(stored.every((t) => t.story === STORY && t.assigned_to === ME)).toBe(true);
    expect(stored.map((t) => t.type)).toEqual(["1", "2"]); // out-of-box values when sys_choice has none
    expect(stored[1]!.remaining_hours).toBe("3");

    const again = await call("sn_dev_create_scrum_tasks", { story: "STRY0010001", tasks });
    expect(again.json.created).toHaveLength(0);
    expect(again.json.skipped_existing).toHaveLength(2);
  });

  test("type values come from sys_choice labels when defined", async () => {
    db.sys_choice!.push({ name: "rm_scrum_task", element: "type", value: "coding_custom", label: "Coding", inactive: "false", language: "en" });
    const { call } = await connect();
    await call("sn_dev_create_scrum_tasks", { story: "STRY0010001", tasks: [{ short_description: "Build it" }] });
    expect(db.rm_scrum_task![0]!.type).toBe("coding_custom");
  });

  test("completing a task zeroes remaining hours and adds the work note", async () => {
    db.rm_scrum_task!.push({ sys_id: "77777777777777777777777777777777", number: "STSK0010001", story: STORY, remaining_hours: "3" });
    const { call } = await connect();
    const res = await call("sn_dev_update_scrum_task", { number: "STSK0010001", state: "complete", work_note: "Built BR 'Assign onboarding task'" });
    expect(res.isError).toBe(false);
    const t = db.rm_scrum_task![0]!;
    expect(t.state).toBe("3");
    expect(t.remaining_hours).toBe("0");
    expect(t.work_notes).toContain("Assign onboarding task");
  });
});

describe("update sets and scope", () => {
  test("create_update_set follows the naming convention and makes it current", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_create_update_set", { story: "STRY0010001", scope: "x_acme_hr", title: "Notifications" });
    expect(res.isError).toBe(false);
    expect(res.json.created).toBe(true);
    expect(res.json.update_set.name).toBe("STRY0010001 - x_acme_hr - Notifications");
    const created = db.sys_update_set!.find((u) => u.name === res.json.update_set.name)!;
    expect(created.application).toBe(SCOPE_HR);
    expect(created.description).toContain("STRY0010001 - Auto-assign onboarding tasks");
    expect(pref("apps.current_app")).toBe(SCOPE_HR);
    expect(pref("sys_update_set")).toBe(created.sys_id);
    expect(pref(`updateSetForScope${SCOPE_HR}`)).toBe(created.sys_id);
  });

  test("create_update_set returns an existing in-progress set instead of a duplicate", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_create_update_set", { story: "STRY0010001", scope: "x_acme_hr", title: "Assignment" });
    expect(res.json.created).toBe(false);
    expect(res.json.update_set.sys_id).toBe(US_HR);
  });

  test("batch parents are not made current and use the Batch label", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_create_update_set", { story: "STRY0010001", scope: "global", title: "Release", role: "batch_parent" });
    expect(res.json.update_set.name).toBe("STRY0010001 - Batch - Release");
    expect(res.json.current).toBe(false);
    expect(pref("sys_update_set")).toBeUndefined();
  });

  test("switch_context by scope + story picks the story's set, and only writes changed preferences", async () => {
    const { call, calls } = await connect();
    const res = await call("sn_dev_switch_context", { scope: "x_acme_hr", story: "STRY0010001" });
    expect(res.isError).toBe(false);
    expect(res.json.update_set.sys_id).toBe(US_HR);
    expect(res.json.switched).toBe(true);
    expect(pref("apps.current_app")).toBe(SCOPE_HR);

    const before = calls.filter((c) => c.method !== "GET").length;
    const again = await call("sn_dev_switch_context", { update_set_sys_id: US_HR });
    expect(again.json.switched).toBe(false);
    expect(calls.filter((c) => c.method !== "GET").length).toBe(before);
  });

  test("switch_context refuses Default and update sets from another scope", async () => {
    const { call } = await connect();
    const def = await call("sn_dev_switch_context", { update_set_sys_id: US_DEFAULT });
    expect(def.isError).toBe(true);
    expect(def.text).toContain("Default");
    const mismatch = await call("sn_dev_switch_context", { scope: "x_acme_hr", update_set_sys_id: US_GLOBAL });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.text).toContain("belongs to Global");
    expect(db.sys_user_preference).toHaveLength(0);
  });

  test("context warns about the Default update set", async () => {
    setPrefs({ "apps.current_app": SCOPE_HR, sys_update_set: US_DEFAULT });
    const { call } = await connect();
    const res = await call("sn_dev_context", { story: "STRY0010001" });
    expect(res.json.current_scope.scope).toBe("x_acme_hr");
    expect(res.json.warnings.join(" ")).toContain("Default");
    expect(res.json.in_progress_update_sets.length).toBeGreaterThan(0);
  });

  test("batching sets the parent and refuses cycles", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_batch_update_sets", { parent_sys_id: US_PARENT, child_sys_ids: [US_HR, US_GLOBAL] });
    expect(res.isError).toBe(false);
    expect(db.sys_update_set!.find((u) => u.sys_id === US_HR)!.parent).toBe(US_PARENT);

    const cycle = await call("sn_dev_batch_update_sets", { parent_sys_id: US_HR, child_sys_ids: [US_PARENT] });
    expect(cycle.isError).toBe(true);
    expect(cycle.text).toContain("cycle");
  });
});

describe("sn_dev_save_artifact", () => {
  const br = { name: "Assign onboarding task", collection: "sn_hr_core_task", script: "(function executeRule(current, previous) {})(current, previous);" };

  test("refuses when the scope has no current update set", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_save_artifact", { table: "sys_script", values: br, scope: "x_acme_hr" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("sn_dev_switch_context");
    expect(db.sys_script).toHaveLength(0);
  });

  test("switches to the given update set, writes, and verifies capture", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_save_artifact", { table: "sys_script", values: br, scope: "x_acme_hr", update_set_sys_id: US_HR });
    expect(res.isError).toBe(false);
    expect(res.json.action).toBe("created");
    expect(res.json.context_switched).toBe(true);
    expect(res.json.captured.update_set_sys_id).toBe(US_HR);
    expect(res.json.warnings).toEqual([]);
    expect(db.sys_script![0]!.sys_scope).toBe(SCOPE_HR);
  });

  test("warns when the change was captured in another update set", async () => {
    setPrefs({ "apps.current_app": SCOPE_HR, sys_update_set: US_HR, [`updateSetForScope${SCOPE_HR}`]: US_HR });
    const { call } = await connect();
    const res = await call("sn_dev_save_artifact", { table: "sys_script", values: br, scope: "x_acme_hr" });
    expect(res.isError).toBe(false);
    captureInto = US_GLOBAL; // simulate the update being captured elsewhere
    const upd = await call("sn_dev_save_artifact", { table: "sys_script", sys_id: res.json.sys_id, values: { script: "// v2" }, scope: "x_acme_hr" });
    expect(upd.json.action).toBe("updated");
    expect(upd.json.warnings.join(" ")).toContain("instead of");
  });

  test("refuses records owned by another scope, sys_scope in values, and non-artifact tables", async () => {
    db.sys_script!.push({ sys_id: "88888888888888888888888888888888", name: "Global BR", sys_scope: "global" });
    const { call } = await connect();
    const other = await call("sn_dev_save_artifact", { table: "sys_script", sys_id: "88888888888888888888888888888888", values: { script: "x" }, scope: "x_acme_hr", update_set_sys_id: US_HR });
    expect(other.isError).toBe(true);
    expect(other.text).toContain("belongs to global");
    const scoped = await call("sn_dev_save_artifact", { table: "sys_script", values: { sys_scope: "global" }, scope: "x_acme_hr", update_set_sys_id: US_HR });
    expect(scoped.isError).toBe(true);
    const acl = await call("sn_dev_save_artifact", { table: "sys_security_acl", values: { name: "x" }, scope: "x_acme_hr" });
    expect(acl.isError).toBe(true);
  });
});

describe("story work notes", () => {
  test("update_scrum_task adds a work note to a story and refuses anything else for it", async () => {
    const { call, calls } = await connect();
    const res = await call("sn_dev_update_scrum_task", { number: "STRY0010001", work_note: "Logo descoped." });
    expect(res.json).toEqual({ story: "STRY0010001", work_note_added: true });
    const patch = calls.find((c) => c.method === "PATCH" && c.path.endsWith(STORY));
    expect(patch!.body).toEqual({ work_notes: "Logo descoped." });
    const state = await call("sn_dev_update_scrum_task", { number: "STRY0010001", state: "complete" });
    expect(state.isError).toBe(true);
  });
});

describe("update set scope", () => {
  test("a new update set lands in the target scope even when the session is in another, and a batch parent leaves the scope alone", async () => {
    setPrefs({ "apps.current_app": "global" });
    const { call } = await connect();
    const res = await call("sn_dev_create_update_set", { story: "STRY0010001", scope: "x_acme_hr", title: "Portal" });
    expect(res.isError).toBe(false);
    expect(res.json.update_set.application_sys_id).toBe(SCOPE_HR);
    const parent = await call("sn_dev_create_update_set", { story: "STRY0010001", scope: "global", title: "Batch two", role: "batch_parent" });
    expect(parent.json.update_set.application_sys_id).toBe("global");
    expect(pref("apps.current_app")).toBe(SCOPE_HR);
  });

  test("reports a set that still lands in the wrong scope", async () => {
    const { call } = await connect();
    // The scope the session ends up in when the switch doesn't take.
    const orig = db.sys_user_preference!;
    db.sys_user_preference = new Proxy(orig, {}) as typeof orig;
    const realFind = orig.find.bind(orig);
    orig.find = ((fn: (p: Rec) => boolean) => {
      const hit = realFind(fn);
      return hit?.name === "apps.current_app" ? { ...hit, value: "global" } : hit;
    }) as typeof orig.find;
    const res = await call("sn_dev_create_update_set", { story: "STRY0010001", scope: "x_acme_hr", title: "Portal" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Ignore");
  });
});

describe("any application file", () => {
  const THEME = "99999999999999999999999999999999";
  const inGlobal = () => setPrefs({ "apps.current_app": "global", sys_update_set: US_GLOBAL, updateSetForScopeglobal: US_GLOBAL });

  test("save_artifact writes any sys_metadata table, e.g. a portal theme", async () => {
    db.sp_theme!.push({ sys_id: THEME, name: "Brand", sys_scope: "global" });
    inGlobal();
    const { call } = await connect();
    const res = await call("sn_dev_save_artifact", { table: "sp_theme", sys_id: THEME, values: { css_variables: "$brand-primary: #FF5200;" }, scope: "global" });
    expect(res.isError).toBe(false);
    expect(res.json.captured.update_set_sys_id).toBe(US_GLOBAL);
    expect(db.sp_theme![0]!.css_variables).toBe("$brand-primary: #FF5200;");
  });

  test("refuses data tables and ACLs, and the dev profile can't read secret tables", async () => {
    inGlobal();
    const { call } = await connect();
    const data = await call("sn_dev_save_artifact", { table: "cmn_location", values: { name: "x" }, scope: "global" });
    expect(data.isError).toBe(true);
    expect(data.text).toContain("not an application file table");
    const acl = await call("sn_dev_save_artifact", { table: "sys_security_acl", values: { name: "x" }, scope: "global" });
    expect(acl.text).toContain("security_admin");
    const secret = await call("sn_query", { table: "basic_auth_credentials" });
    expect(secret.isError).toBe(true);
    const theme = await call("sn_query", { table: "sp_theme" });
    expect(theme.isError).toBe(false);
  });

  test("delete_artifact deletes in scope and verifies the DELETE capture", async () => {
    db.sp_theme!.push({ sys_id: THEME, name: "Old", sys_scope: "global" });
    inGlobal();
    const { call } = await connect();
    const res = await call("sn_dev_delete_artifact", { table: "sp_theme", sys_id: THEME, scope: "global" });
    expect(res.isError).toBe(false);
    expect(res.json.captured.action).toBe("DELETE");
    expect(res.json.warnings).toEqual([]);
    expect(db.sp_theme).toHaveLength(0);
  });

  test("attach_file copies the story's attachment into an image field and captures the record", async () => {
    db.sp_theme!.push({ sys_id: THEME, name: "Brand", sys_scope: "global" });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    attachments.push({ sys_id: "b".repeat(32), file_name: "logo.png", table_name: "rm_story", table_sys_id: STORY, content_type: "image/png", size_bytes: String(png.length), data: png });
    inGlobal();
    const { call } = await connect();
    const res = await call("sn_dev_attach_file", { table: "sp_theme", sys_id: THEME, scope: "global", source_attachment_sys_id: "b".repeat(32), image_field: "logo" });
    expect(res.isError).toBe(false);
    const uploaded = attachments[1]!;
    expect(uploaded).toMatchObject({ table_name: "ZZ_YYsp_theme", table_sys_id: THEME, file_name: "logo", content_type: "image/png" });
    expect([...uploaded.data!]).toEqual([...png]);
    expect(db.sp_theme![0]!.logo).toBe(uploaded.sys_id);
    expect(res.json.captured.update_set_sys_id).toBe(US_GLOBAL);
    expect(res.json.warnings).toEqual([]);
  });

  test("attach_file refuses non-image fields and missing sources", async () => {
    db.sp_theme!.push({ sys_id: THEME, name: "Brand", sys_scope: "global" });
    inGlobal();
    const { call } = await connect();
    const both = await call("sn_dev_attach_file", { table: "sp_theme", sys_id: THEME, scope: "global" });
    expect(both.isError).toBe(true);
    const field = await call("sn_dev_attach_file", { table: "sp_theme", sys_id: THEME, scope: "global", content_base64: "iVBORw0KGgo=", content_type: "image/png", image_field: "name" });
    expect(field.text).toContain("not an image field");
    expect(attachments).toHaveLength(0);
  });

  test("move_updates moves a record's change out of Default, and refuses another scope's set", async () => {
    db.sys_update_set!.push({ sys_id: "7".repeat(32), name: "Default", state: "in progress", application: "global", parent: "", is_default: "true" });
    db.sys_update_xml!.push({ sys_id: "c".repeat(32), name: `sp_theme_${THEME}`, type: "Theme", target_name: "Brand", action: "INSERT_OR_UPDATE", application: "global", update_set: "7".repeat(32) });
    const { call } = await connect();
    const wrong = await call("sn_dev_move_updates", { target_update_set_sys_id: US_HR, records: [{ table: "sp_theme", sys_id: THEME }] });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toContain("Nothing was moved");
    const res = await call("sn_dev_move_updates", { target_update_set_sys_id: US_GLOBAL, records: [{ table: "sp_theme", sys_id: THEME }] });
    expect(res.isError).toBe(false);
    expect(res.json.updates[0]).toMatchObject({ changed: true, from: "Default" });
    expect(db.sys_update_xml!.find((x) => x.sys_id === "c".repeat(32))!.update_set).toBe(US_GLOBAL);
    const toDefault = await call("sn_dev_move_updates", { target_update_set_sys_id: "7".repeat(32), update_xml_sys_ids: ["c".repeat(32)] });
    expect(toDefault.text).toContain("Default");
  });
});

describe("review and complete", () => {
  beforeEach(() => {
    db.sys_update_set!.find((u) => u.sys_id === US_HR)!.parent = US_PARENT;
    db.sys_update_set!.find((u) => u.sys_id === US_GLOBAL)!.parent = US_PARENT;
    db.sys_update_xml!.push(
      { sys_id: "x1", name: "sys_script_abc", type: "Business Rule", target_name: "Assign", action: "INSERT_OR_UPDATE", application: SCOPE_HR, update_set: US_HR, sys_updated_by: "dev.user" },
      { sys_id: "x2", name: "sys_script_include_def", type: "Script Include", target_name: "Util", action: "INSERT_OR_UPDATE", application: "global", update_set: US_HR, sys_updated_by: "dev.user" },
      { sys_id: "x3", name: "sys_app_module_ghi", type: "Module", target_name: "Menu", action: "DELETE", application: "global", update_set: US_GLOBAL, sys_updated_by: "dev.user" },
    );
  });

  test("review covers the batch and flags scope mismatches and deletes", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_review_update_set", { update_set_sys_id: US_PARENT });
    expect(res.isError).toBe(false);
    expect(res.json.sets.map((s: any) => s.update_set.sys_id)).toEqual([US_PARENT, US_HR, US_GLOBAL]);
    const hr = res.json.sets[1];
    expect(hr.count).toBe(2);
    expect(hr.findings.join(" ")).toContain("another application");
    expect(res.json.sets[2].findings.join(" ")).toContain("DELETE");
  });

  test("complete refuses a batch child and completes the whole batch from its base", async () => {
    const { call } = await connect();
    const child = await call("sn_dev_complete_update_set", { update_set_sys_id: US_HR });
    expect(child.isError).toBe(true);
    expect(child.text).toContain("Complete the batch base");

    const res = await call("sn_dev_complete_update_set", { update_set_sys_id: US_PARENT });
    expect(res.isError).toBe(false);
    expect(res.json.completed).toHaveLength(3);
    for (const id of [US_PARENT, US_HR, US_GLOBAL]) expect(db.sys_update_set!.find((u) => u.sys_id === id)!.state).toBe("complete");
  });

  test("complete refuses empty work update sets", async () => {
    db.sys_update_xml = [];
    const { call } = await connect();
    const res = await call("sn_dev_complete_update_set", { update_set_sys_id: US_PARENT });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("captured nothing");
    expect(db.sys_update_set!.find((u) => u.sys_id === US_HR)!.state).toBe("in progress");
  });
});

describe("sn_dev_record_test_steps", () => {
  const plan = {
    story: "STRY0010001",
    title: "Onboarding task auto-assignment",
    acceptance_criteria: ["Tasks are assigned to the location's HR group"],
    preconditions: ["Impersonate an HR manager (role sn_hr_core.manager)"],
    steps: [{ action: "Open HR > Onboarding > New and submit a case for a London employee", expected: "Each onboarding task's Assignment group is London HR" }],
    negative_steps: [{ action: "Submit a case for an employee with no location", expected: "Tasks fall back to the HR default group" }],
  };

  test("creates a testing task and a story work note with the formatted plan", async () => {
    const { call } = await connect();
    const res = await call("sn_dev_record_test_steps", plan);
    expect(res.isError).toBe(false);
    expect(res.json.saved.scrum_task.created).toBe(true);
    expect(res.json.saved.story_work_note).toBe(true);
    const task = db.rm_scrum_task![0]!;
    expect(task.type).toBe("4");
    expect(task.description).toContain("Expected: Each onboarding task's Assignment group is London HR");
    expect(db.rm_story![0]!.work_notes).toContain("MANUAL TEST PLAN");
  });

  test("updates the existing testing task instead of creating another", async () => {
    db.rm_scrum_task!.push({ sys_id: "99999999999999999999999999999999", number: "STSK0010009", story: STORY, type: "4" });
    const { call } = await connect();
    const res = await call("sn_dev_record_test_steps", { ...plan, save_to: "scrum_task" });
    expect(res.json.saved.scrum_task).toMatchObject({ sys_id: "99999999999999999999999999999999", created: false });
    expect(db.rm_scrum_task).toHaveLength(1);
    expect(db.rm_story![0]!.work_notes).toBeUndefined();
  });

  test("formatTestPlan numbers steps and lists update sets", () => {
    const text = formatTestPlan({ number: "STRY1", short_description: "x" }, { title: "T", steps: [{ action: "a1", expected: "e1" }] }, ["US1 (Global, in progress)"]);
    expect(text).toContain("1. a1\n   Expected: e1");
    expect(text).toContain("Update sets under test:\n1. US1 (Global, in progress)");
  });
});

describe("sn_dev_attach_run_log", () => {
  const log = {
    story: "STRY0010001",
    summary: "Built the onboarding auto-assignment business rule in x_acme_hr.",
    agent: "Claude Code",
    actions: [
      { tool: "sn_dev_get_story", description: "Read STRY0010001 requirements" },
      { tool: "sn_dev_save_artifact", description: "Created business rule Assign onboarding tasks", result: "created, captured in STRY0010001 - x_acme_hr - Assignment" },
    ],
    artifacts: [{ table: "sys_script", name: "Assign onboarding tasks", change: "created" }],
    open_items: ["Create the read ACL by hand"],
  };

  test("attaches a .txt log with the agent's actions and the story's captured changes, plus a work note", async () => {
    db.rm_scrum_task!.push({ sys_id: "9".repeat(32), number: "STSK0010001", story: STORY, short_description: "Build rule", type: "2", state: "3" });
    db.sys_update_xml!.push({ sys_id: "c".repeat(32), name: "sys_script_abc", type: "Business Rule", target_name: "Assign onboarding tasks", action: "INSERT_OR_UPDATE", application: SCOPE_HR, update_set: US_HR, sys_updated_by: "dev.user", sys_updated_on: "2026-12-22 10:00:00" });
    const { call } = await connect();
    const res = await call("sn_dev_attach_run_log", log);
    expect(res.isError).toBe(false);
    const file = attachments[0]!;
    expect(file).toMatchObject({ table_name: "rm_story", table_sys_id: STORY, content_type: "text/plain" });
    expect(file.file_name).toMatch(/^STRY0010001-agent-run-\d{8}-\d{6}\.txt$/);
    const text = new TextDecoder().decode(file.data);
    expect(text).toContain("AGENT RUN LOG: STRY0010001");
    expect(text).toContain("2. [sn_dev_save_artifact] Created business rule Assign onboarding tasks\n   Result: created");
    expect(text).toContain('- created: sys_script "Assign onboarding tasks"');
    expect(text).toContain("STSK0010001 [3] Build rule");
    expect(text).toContain('INSERT_OR_UPDATE Business Rule "Assign onboarding tasks" by dev.user');
    expect(text).toContain("Run as: Dev User (dev.user)");
    expect(res.json.attachment.size_bytes).toBe(file.data!.length);
    expect(db.rm_story![0]!.work_notes).toContain(`Agent run log attached: ${file.file_name}`);
  });

  test("honours file_name and add_work_note=false, and refuses non-.txt names", async () => {
    const { call } = await connect();
    const bad = await call("sn_dev_attach_run_log", { ...log, file_name: "run.log" });
    expect(bad.isError).toBe(true);
    const res = await call("sn_dev_attach_run_log", { ...log, file_name: "run.txt", add_work_note: false });
    expect(res.isError).toBe(false);
    expect(attachments).toHaveLength(1);
    expect(attachments[0]!.file_name).toBe("run.txt");
    expect(db.rm_story![0]!.work_notes).toBeUndefined();
  });

  test("formatRunLog leaves out empty sections", () => {
    const text = formatRunLog({ number: "STRY1", short_description: "x" }, { summary: "s", actions: [{ description: "did a" }] }, { generated_at: "t", scrum_tasks: [], update_sets: [] });
    expect(text).toContain("1. did a");
    expect(text).not.toContain("Scrum tasks");
    expect(text).not.toContain("Decisions");
  });
});
