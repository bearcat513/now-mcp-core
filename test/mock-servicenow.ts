import type { FetchFn } from "../src/servicenow.ts";

export interface RecordedCall {
  method: string;
  path: string;
  params: Record<string, string>;
  auth: string | null;
  body: unknown;
}

export type Handler = (call: RecordedCall) => { status?: number; body: unknown } | undefined;

/**
 * A fake ServiceNow: routes by path (and optionally sysparm_query) and records every call.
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
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);

    const route = routes[`${call.method} ${call.path}`] ?? routes[call.path];
    const out =
      typeof route === "function"
        ? (route as Handler)(call)
        : route !== undefined
          ? { body: { result: route } }
          : undefined;
    if (!out) {
      return Response.json({ error: { message: "No Record found", detail: call.path }, status: "failure" }, { status: 404 });
    }
    return Response.json(out.body, { status: out.status ?? 200 });
  };
  return { fetch, calls };
}

/** sys_db_object rows for a small incident -> task hierarchy. */
export const dbObjects: Record<string, { name: string; label: string; "super_class.name": string }> = {
  task: { name: "task", label: "Task", "super_class.name": "" },
  incident: { name: "incident", label: "Incident", "super_class.name": "task" },
  cmdb_ci_server: { name: "cmdb_ci_server", label: "Server", "super_class.name": "cmdb_ci" },
  cmdb_ci: { name: "cmdb_ci", label: "Configuration Item", "super_class.name": "" },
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
