/**
 * Shared pieces of the development toolkit (story-driven development on a sub-production instance):
 * story lookup, application scopes, the current user's scope/update set preferences and choice values.
 *
 * How scope and update set switching works over REST: every Table API request runs in a new session,
 * and a new session reads the user's current application from the `apps.current_app` preference and
 * the current update set from `sys_update_set` (plus the per-application `updateSetForScope<scope id>`).
 * Setting those preferences is what the application and update set pickers do, so writes made after
 * a switch are created in that scope and captured in that update set.
 */
import { z } from "zod";
import { display, raw, recordNumber, sysId, ToolInputError } from "../../helpers.ts";
import type { ToolContext } from "../shared.ts";

export const STORY_TABLE = "rm_story";
export const SCRUM_TASK_TABLE = "rm_scrum_task";
export const UPDATE_SET_TABLE = "sys_update_set";
export const UPDATE_XML_TABLE = "sys_update_xml";
export const SCOPE_TABLE = "sys_scope";
export const PREFERENCE_TABLE = "sys_user_preference";
export const CHOICE_TABLE = "sys_choice";

/**
 * Well-known application files, for descriptions and examples. The toolkit isn't limited to these:
 * any table that extends sys_metadata (so its records are application files captured in update sets)
 * can be written, e.g. portal themes (sp_theme), portals (sp_portal), widgets (sp_widget), style sheets
 * (sp_css), catalog items or UI Builder records. See assertArtifactTable.
 */
export const DEV_ARTIFACT_TABLES = [
  "sys_script", // business rules
  "sys_script_include",
  "sys_script_client", // client scripts
  "sys_ui_policy",
  "sys_ui_policy_action",
  "sys_ui_action",
  "sys_ui_script",
  "sys_ui_page",
  "sys_data_policy2",
  "sys_data_policy_rule",
  "sys_properties",
  "sys_db_object", // tables
  "sys_dictionary", // fields
  "sys_documentation", // field labels
  "sys_choice",
  "sysevent_register",
  "sysevent_script_action",
  "sysevent_email_action", // notifications
  "sysauto_script", // scheduled script jobs
  "sys_ws_definition", // scripted REST APIs
  "sys_ws_operation",
  "sys_ui_list",
  "sys_ui_section",
  "sys_ui_element",
  "sys_user_role",
  "sys_app_module",
  "sys_app_application",
  "sys_ux_client_script",
  "sp_portal",
  "sp_theme",
  "sp_css",
  "sp_widget",
  "sp_page",
] as const;

/** The base table of every application file. */
export const METADATA_TABLE = "sys_metadata";

/**
 * Application files the toolkit never writes. ACLs need security_admin elevation, which a REST session
 * can't take, so the agent gives the user the ACL definition to create by hand.
 */
export const DEV_BLOCKED_TABLES: Readonly<Record<string, string>> = {
  sys_security_acl: "ACLs need security_admin elevation, which a REST session can't take. Give the user the ACL definition to create by hand.",
  sys_security_acl_role: "ACL roles need security_admin elevation, which a REST session can't take. Give the user the ACL definition to create by hand.",
};

/**
 * Tables holding secrets: the dev profile can't read them (and so can't write them either). Credentials
 * and keys don't belong in update sets; the user sets them up per instance.
 */
export const DEV_SECRET_TABLES = [
  "discovery_credentials*", // the credential hierarchy (basic auth, API key, SSH, JDBC, ...)
  "basic_auth_credentials",
  "api_key_credentials",
  "oauth_credential",
  "sys_auth_profile_basic",
  "sys_certificate",
  "sys_user_token",
] as const;

/** Refuses tables whose records aren't application files, and blocked ones. */
export async function assertArtifactTable(ctx: ToolContext, table: string) {
  const blocked = DEV_BLOCKED_TABLES[table];
  if (blocked) throw new ToolInputError(`${table} can't be written by this toolkit: ${blocked}`);
  ctx.policy.assertRead(table);
  if ((DEV_ARTIFACT_TABLES as readonly string[]).includes(table)) return;
  let chain: string[];
  try {
    chain = await ctx.meta.hierarchy(table);
  } catch {
    throw new ToolInputError(`No table "${table}" was found. Find it with sn_find_tables.`);
  }
  if (!chain.includes(METADATA_TABLE)) {
    throw new ToolInputError(
      `${table} is not an application file table (it doesn't extend ${METADATA_TABLE}), so its records are data and aren't captured in ` +
        "update sets. Configure the application file that produces this data instead, or ask the user how they move this data between instances.",
    );
  }
}

/** Tables every development tool needs to read. */
export const DEV_TABLES = [STORY_TABLE, SCRUM_TASK_TABLE, UPDATE_SET_TABLE, UPDATE_XML_TABLE, SCOPE_TABLE] as const;

export const PREF_CURRENT_APP = "apps.current_app";
export const PREF_UPDATE_SET = "sys_update_set";
export const prefUpdateSetForScope = (scopeId: string) => `updateSetForScope${scopeId}`;

/** The global scope's sys_scope record has the literal sys_id "global". */
export const GLOBAL_SCOPE_ID = "global";

export const UPDATE_SET_STATE = { inProgress: "in progress", complete: "complete", ignore: "ignore" } as const;

type Row = Record<string, unknown>;

export const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

/** A scope given as its namespace (x_acme_hr, global) or as a sys_id. */
export const scopeRef = z
  .string()
  .regex(/^(?:global|[0-9a-f]{32}|[a-z][a-z0-9_]{1,40})$/, "scope namespace (e.g. x_acme_hr or global) or sys_id")
  .describe('Application scope: its namespace (e.g. "x_acme_hr", "sn_hr_core" or "global") or its sys_id');

export const storyRef = {
  story: recordNumber.optional().describe("Story number, e.g. STRY0010001"),
  story_sys_id: sysId.optional(),
};

/** Any sys_id-shaped value or "global". */
export const scopeIdSchema = z.union([sysId, z.literal(GLOBAL_SCOPE_ID)]);

export interface Scope {
  sys_id: string;
  scope: string;
  name: string;
}

export interface UpdateSet {
  sys_id: string;
  name: string;
  state: string;
  application: string;
  application_name: string;
  parent: string;
  parent_name: string;
  is_default: boolean;
  description: string;
}

const UPDATE_SET_FIELDS = "sys_id,name,state,application,application.name,application.scope,parent,parent.name,is_default,description,sys_created_by";

export function toUpdateSet(r: Row): UpdateSet {
  return {
    sys_id: str(r.sys_id),
    name: str(r.name),
    state: str(r.state),
    application: str(r.application) || GLOBAL_SCOPE_ID,
    application_name: str(r["application.name"]) || (str(r.application) === GLOBAL_SCOPE_ID ? "Global" : ""),
    parent: str(r.parent),
    parent_name: str(r["parent.name"]),
    is_default: str(r.is_default) === "true",
    description: str(r.description),
  };
}

export function assertDevRead(ctx: ToolContext, ...tables: string[]) {
  for (const t of tables) ctx.policy.assertRead(t);
}

/** Looks up a scope by namespace or sys_id. */
export async function resolveScope(ctx: ToolContext, ref: string): Promise<Scope> {
  assertDevRead(ctx, SCOPE_TABLE);
  if (ref === GLOBAL_SCOPE_ID) return { sys_id: GLOBAL_SCOPE_ID, scope: GLOBAL_SCOPE_ID, name: "Global" };
  const query = /^[0-9a-f]{32}$/.test(ref) ? `sys_id=${ref}` : `scope=${ref}`;
  const rows: Row[] = await ctx.sn(`/api/now/table/${SCOPE_TABLE}`, {
    params: { sysparm_query: query, sysparm_fields: "sys_id,scope,name", sysparm_limit: 1 },
  });
  const row = rows[0];
  if (!row) throw new ToolInputError(`No application scope "${ref}" was found. Check sys_scope (scope field) for the namespace.`);
  return { sys_id: str(row.sys_id), scope: str(row.scope), name: str(row.name) };
}

export async function getUpdateSet(ctx: ToolContext, id: string): Promise<UpdateSet> {
  const rows: Row[] = await ctx.sn(`/api/now/table/${UPDATE_SET_TABLE}`, {
    params: { sysparm_query: `sys_id=${id}`, sysparm_fields: UPDATE_SET_FIELDS, sysparm_limit: 1 },
  });
  if (!rows[0]) throw new ToolInputError(`No update set ${id} was found (or the user can't read it).`);
  return toUpdateSet(rows[0]);
}

export async function queryUpdateSets(ctx: ToolContext, query: string, limit = 50): Promise<UpdateSet[]> {
  const rows: Row[] = await ctx.sn(`/api/now/table/${UPDATE_SET_TABLE}`, {
    params: { sysparm_query: query, sysparm_fields: UPDATE_SET_FIELDS, sysparm_limit: limit },
  });
  return rows.map(toUpdateSet);
}

/** Refuses update sets that must not receive new work. */
export function assertWorkable(us: UpdateSet) {
  if (us.is_default || us.name === "Default") {
    throw new ToolInputError(
      `"${us.name}" is a Default update set. Best practice is never to develop in Default: create a named update set for the story with sn_dev_create_update_set.`,
    );
  }
  if (us.state !== UPDATE_SET_STATE.inProgress) {
    throw new ToolInputError(`Update set "${us.name}" is ${us.state || "not in progress"}; only in-progress update sets can capture changes.`);
  }
}

// ---------------------------------------------------------------------------
// Stories

const STORY_FIELDS = [
  "sys_id",
  "number",
  "short_description",
  "description",
  "acceptance_criteria",
  "state",
  "priority",
  "story_points",
  "product",
  "epic",
  "sprint",
  "release",
  "theme",
  "classification",
  "type",
  "blocked",
  "blocked_reason",
  "assigned_to",
  "assignment_group",
  "opened_by",
  "sys_created_on",
  "sys_updated_on",
];

export interface StoryRef {
  sys_id: string;
  number: string;
  short_description: string;
}

/** Finds a story by number or sys_id. With `full`, returns every requirement field as display values. */
export async function resolveStory(ctx: ToolContext, ref: { story?: string; story_sys_id?: string }, full = false): Promise<StoryRef & { record: Row }> {
  assertDevRead(ctx, STORY_TABLE);
  if (Boolean(ref.story) === Boolean(ref.story_sys_id)) throw new ToolInputError("Pass exactly one of story or story_sys_id.");
  const query = ref.story ? `number=${ref.story}` : `sys_id=${ref.story_sys_id}`;
  const fields = full ? await ctx.policy.allowedFields(STORY_TABLE, STORY_FIELDS) : ["sys_id", "number", "short_description"];
  const rows: Row[] = await ctx.sn(`/api/now/table/${STORY_TABLE}`, {
    params: { sysparm_query: query, sysparm_fields: fields.join(","), sysparm_display_value: "all", sysparm_limit: 1 },
  });
  const row = rows[0];
  if (!row) throw new ToolInputError(`No story ${ref.story ?? ref.story_sys_id} was found in ${STORY_TABLE} (or the user can't see it).`);
  return {
    sys_id: str(raw(row.sys_id)),
    number: str(raw(row.number)),
    short_description: str(display(row.short_description)),
    record: row,
  };
}

// ---------------------------------------------------------------------------
// Current user and preferences

export async function currentUser(ctx: ToolContext): Promise<{ sys_id: string; user_name: string; name: string }> {
  const [user] = await ctx.sn<Row[]>("/api/now/table/sys_user", {
    params: { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "sys_id,user_name,name", sysparm_limit: 1 },
  });
  if (!user) throw new Error("Could not resolve the current user (javascript: queries may be blocked)");
  return { sys_id: str(user.sys_id), user_name: str(user.user_name), name: str(user.name) };
}

/** The current user's values for the given preference names. */
export async function readPreferences(ctx: ToolContext, names: string[]): Promise<Map<string, { sys_id: string; value: string }>> {
  assertDevRead(ctx, PREFERENCE_TABLE);
  const rows: Row[] = await ctx.sn(`/api/now/table/${PREFERENCE_TABLE}`, {
    params: {
      sysparm_query: `user=javascript:gs.getUserID()^nameIN${names.join(",")}`,
      sysparm_fields: "sys_id,name,value",
      sysparm_limit: 50,
    },
  });
  const out = new Map<string, { sys_id: string; value: string }>();
  for (const r of rows) out.set(str(r.name), { sys_id: str(r.sys_id), value: str(r.value) });
  return out;
}

/** Sets the current user's preferences, updating existing rows and creating missing ones. */
export async function writePreferences(ctx: ToolContext, values: Record<string, string>) {
  const names = Object.keys(values);
  const existing = await readPreferences(ctx, names);
  let userId: string | undefined;
  for (const name of names) {
    const value = values[name]!;
    const row = existing.get(name);
    if (row) {
      if (row.value !== value) {
        await ctx.sn(`/api/now/table/${PREFERENCE_TABLE}/${row.sys_id}`, {
          method: "PATCH",
          body: { value },
          params: { sysparm_fields: "sys_id" },
        });
      }
    } else {
      userId ??= (await currentUser(ctx)).sys_id;
      await ctx.sn(`/api/now/table/${PREFERENCE_TABLE}`, {
        method: "POST",
        body: { user: userId, name, value, type: "string" },
        params: { sysparm_fields: "sys_id" },
      });
    }
  }
}

export interface DevContext {
  scope: Scope | null;
  update_set: UpdateSet | null;
}

/** The current user's application scope and that scope's current update set. */
export async function readDevContext(ctx: ToolContext): Promise<DevContext> {
  const prefs = await readPreferences(ctx, [PREF_CURRENT_APP, PREF_UPDATE_SET]);
  const appId = prefs.get(PREF_CURRENT_APP)?.value || GLOBAL_SCOPE_ID;
  let scope: Scope | null = null;
  try {
    scope = await resolveScope(ctx, appId);
  } catch {
    scope = null;
  }
  // The per-scope preference wins; the plain one is what older releases and the global scope use.
  const perScope = (await readPreferences(ctx, [prefUpdateSetForScope(appId)])).get(prefUpdateSetForScope(appId))?.value;
  const usId = perScope || prefs.get(PREF_UPDATE_SET)?.value;
  let update_set: UpdateSet | null = null;
  if (usId && /^[0-9a-f]{32}$/.test(usId)) {
    try {
      update_set = await getUpdateSet(ctx, usId);
    } catch {
      update_set = null;
    }
  }
  return { scope, update_set };
}

/**
 * Makes `scope` the current application and `updateSet` its current update set, writing only the
 * preferences that differ. Validates that the update set belongs to the scope and can take changes.
 */
export async function switchContext(
  ctx: ToolContext,
  scope: Scope,
  updateSet: UpdateSet,
): Promise<{ scope: Scope; update_set: UpdateSet; switched: boolean }> {
  assertWorkable(updateSet);
  if (updateSet.application !== scope.sys_id) {
    throw new ToolInputError(
      `Update set "${updateSet.name}" belongs to ${updateSet.application_name || updateSet.application}, not ${scope.name} (${scope.scope}). ` +
        "Changes are captured in the update set of the record's own application, so use (or create) an update set in the target scope.",
    );
  }
  const wanted: Record<string, string> = {
    [PREF_CURRENT_APP]: scope.sys_id,
    [PREF_UPDATE_SET]: updateSet.sys_id,
    [prefUpdateSetForScope(scope.sys_id)]: updateSet.sys_id,
  };
  const current = await readPreferences(ctx, Object.keys(wanted));
  const changed = Object.fromEntries(Object.entries(wanted).filter(([k, v]) => current.get(k)?.value !== v));
  if (Object.keys(changed).length) await writePreferences(ctx, changed);
  return { scope, update_set: updateSet, switched: Object.keys(changed).length > 0 };
}

// ---------------------------------------------------------------------------
// Choices

/**
 * Maps friendly names to a choice field's stored values, from sys_choice (labels matched case-insensitively,
 * most specific table first), falling back to the out-of-box values.
 */
export async function choiceValue(
  ctx: ToolContext,
  table: string,
  field: string,
  wanted: string,
  labels: readonly string[],
  fallback: string,
): Promise<string> {
  try {
    const chain = await ctx.meta.hierarchy(table);
    const rows: Row[] = await ctx.sn(`/api/now/table/${CHOICE_TABLE}`, {
      params: {
        sysparm_query: `nameIN${chain.join(",")}^element=${field}^inactive=false^language=en`,
        sysparm_fields: "name,value,label",
        sysparm_limit: 200,
      },
    });
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const targets = new Set([norm(wanted), ...labels.map(norm)]);
    const sorted = [...rows].sort((a, b) => chain.indexOf(str(a.name)) - chain.indexOf(str(b.name)));
    const hit = sorted.find((r) => targets.has(norm(str(r.label))));
    if (hit) return str(hit.value);
  } catch {}
  return fallback;
}

/** Plain-text formatting of numbered steps, shared by test plans and task descriptions. */
export const numbered = (items: readonly string[]) => items.map((s, i) => `${i + 1}. ${s}`).join("\n");
