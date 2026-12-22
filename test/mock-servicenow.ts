import type { FetchFn } from "../src/servicenow.ts";

export interface RecordedCall {
  method: string;
  path: string;
  params: Record<string, string>;
  auth: string | null;
  headers: Headers;
  body: unknown;
}

export type Handler = (
  call: RecordedCall,
) => { status?: number; body: unknown; headers?: Record<string, string> } | undefined;

/**
 * A fake ServiceNow: routes by "METHOD /path" or "/path" and records every call.
 * Unmatched requests return 404 like the real Table API.
 */
export function mockServiceNow(routes: Record<string, Handler | unknown>) {
  const calls: RecordedCall[] = [];
  const fetch: FetchFn = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const headers = new Headers(init?.headers);
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      path: url.pathname,
      params: Object.fromEntries(url.searchParams),
      auth: headers.get("authorization"),
      headers,
      body:
        init?.body instanceof Uint8Array ? init.body
        : init?.body ? JSON.parse(String(init.body))
        : undefined,
    };
    calls.push(call);

    const route = routes[`${call.method} ${call.path}`] ?? routes[call.path];
    const out =
      typeof route === "function"
        ? (route as Handler)(call)
        : route !== undefined
          ? { body: { result: route } }
          : undefined;
    if (out?.body instanceof Uint8Array) {
      return new Response(out.body, { status: out.status ?? 200, headers: out.headers });
    }
    if (out && out.status === 204) return new Response(null, { status: 204 });
    if (!out) {
      return Response.json({ error: { message: "No Record found", detail: call.path }, status: "failure" }, { status: 404 });
    }
    return Response.json(out.body, { status: out.status ?? 200, headers: out.headers });
  };
  return { fetch, calls };
}

/** sys_db_object rows for a small hierarchy. */
export const dbObjects: Record<string, { name: string; label: string; "super_class.name": string }> = {
  task: { name: "task", label: "Task", "super_class.name": "" },
  incident: { name: "incident", label: "Incident", "super_class.name": "task" },
  problem: { name: "problem", label: "Problem", "super_class.name": "task" },
  cmdb_ci_server: { name: "cmdb_ci_server", label: "Server", "super_class.name": "cmdb_ci" },
  cmdb_ci: { name: "cmdb_ci", label: "Configuration Item", "super_class.name": "" },
  sys_user: { name: "sys_user", label: "User", "super_class.name": "" },
  sys_user_group: { name: "sys_user_group", label: "Group", "super_class.name": "" },
  kb_knowledge: { name: "kb_knowledge", label: "Knowledge", "super_class.name": "" },
};

export const sysDbObjectHandler: Handler = ({ params }) => {
  const q = params.sysparm_query ?? "";
  const exact = /^name=([a-z0-9_]+)$/.exec(q);
  if (exact) {
    const row = dbObjects[exact[1]!];
    return { body: { result: row ? [row] : [] } };
  }
  const like = /nameLIKE([^^]+)/.exec(q)?.[1] ?? "";
  return { body: { result: Object.values(dbObjects).filter((r) => r.name.includes(like) || r.label.toLowerCase().includes(like)) } };
};

const f = (name: string, element: string, type: string, extra: { reference?: string; read_only?: boolean; mandatory?: boolean; label?: string } = {}) => ({
  name,
  element,
  column_label: extra.label ?? element,
  "internal_type.name": type,
  "reference.name": extra.reference ?? "",
  mandatory: String(Boolean(extra.mandatory)),
  read_only: String(Boolean(extra.read_only)),
});

/** sys_dictionary rows for the tables above. */
export const dictionary = [
  f("task", "sys_id", "GUID", { read_only: true }),
  f("task", "number", "string", { read_only: true, label: "Number" }),
  f("task", "short_description", "string", { label: "Short description" }),
  f("task", "state", "integer", { label: "State" }),
  f("task", "priority", "integer"),
  f("task", "assigned_to", "reference", { reference: "sys_user" }),
  f("task", "assignment_group", "reference", { reference: "sys_user_group" }),
  f("task", "comments", "journal_input"),
  f("task", "work_notes", "journal_input"),
  f("task", "close_notes", "string", { label: "Resolution notes" }),
  f("incident", "state", "integer", { label: "Incident state", mandatory: true }),
  f("incident", "caller_id", "reference", { reference: "sys_user", label: "Caller" }),
  f("incident", "u_ssn", "string"),
  f("sys_user", "sys_id", "GUID", { read_only: true }),
  f("sys_user", "name", "string"),
  f("sys_user", "email", "email"),
  f("sys_user", "mobile_phone", "ph_number"),
  f("sys_user", "manager", "reference", { reference: "sys_user" }),
  f("sys_user", "roles", "user_roles"),
  f("sys_user_group", "name", "string"),
];

/** Filters `dictionary` by the nameIN list in the query, like the real table. */
export const dictionaryHandler: Handler = ({ params }) => {
  const tables = /nameIN([^^]+)/.exec(params.sysparm_query ?? "")?.[1]?.split(",") ?? [];
  return { body: { result: dictionary.filter((r) => tables.includes(r.name)) } };
};

/** Routes every test needs for metadata lookups. */
export const metadataRoutes = {
  "/api/now/table/sys_db_object": sysDbObjectHandler,
  "/api/now/table/sys_dictionary": dictionaryHandler,
};
