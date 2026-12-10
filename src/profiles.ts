/**
 * Process-area profiles. Each profile is served at /mcp/<name> and gives one Copilot Studio agent a
 * small, focused tool set (at most MAX_TOOLS_PER_PROFILE) and table surface.
 *
 * A profile can only narrow the env config, never widen it: its table allowlist is intersected with
 * SN_ALLOWED_TABLES, its denied tables and fields are added to the env ones, and its writable tables and
 * write groups are intersected with SN_WRITABLE_TABLES and SN_WRITE_TOOLS. SN_READ_ONLY stays the master switch.
 */
import type { WriteToolGroup } from "./config.ts";
import { parseFieldRules, tablePatterns, type FieldRule, type TablePatterns } from "./patterns.ts";

/** Keep each profile below this so the model chooses tools reliably. Enforced by a test. */
export const MAX_TOOLS_PER_PROFILE = 20;

/** The profile served at /mcp. */
export const DEFAULT_PROFILE = "default";

export interface ProfileDefinition {
  /** One line for /health and the startup log. */
  description: string;
  /** Tool names this profile may register. Omitted = every tool the config allows. */
  tools?: readonly string[];
  /** Tables this profile may read (names or prefix patterns). Omitted = the env allowlist as-is. */
  allowedTables?: readonly string[];
  /** Added to SN_DENIED_TABLES. */
  deniedTables?: readonly string[];
  /** Tables the generic write tools may write; intersected with SN_WRITABLE_TABLES. Omitted = env as-is. */
  writableTables?: readonly string[];
  /** Write groups; intersected with SN_WRITE_TOOLS. Omitted = env as-is. */
  writeTools?: readonly WriteToolGroup[];
  /** Added to SN_DENIED_FIELDS. */
  deniedFields?: readonly string[];
  /** Server instructions sent to the client. Omitted = the generic instructions. */
  instructions?: string;
}

/** Read tools every process-area profile gets. */
const CORE = [
  "sn_whoami",
  "sn_get_record",
  "sn_query",
  "sn_aggregate",
  "sn_get_journal",
  "sn_search_knowledge",
  "sn_describe_table",
  "sn_get_choices",
] as const;

const PEOPLE = ["sys_user", "sys_user_group", "cmn_location", "core_company", "cmn_department"];

const COMMON_TIPS = `Tips: use sn_whoami or javascript:gs.getUserID() in encoded queries for "me"/"my". Pass fields to sn_query
and keep limit small; use sn_aggregate for counts and averages. Invalid field names in an encoded query are silently
ignored, so check names with sn_describe_table and values of choice fields (state, priority) with sn_get_choices.
Before any write, show the user exactly what will change and get their confirmation.`;

const DEFINITIONS = {
  [DEFAULT_PROFILE]: {
    description: "Everything the env config allows (power users, testing)",
  },

  itsm: {
    description: "IT service management: incidents, problems, changes",
    tools: [...CORE, "sn_add_comment", "sn_add_work_note", "sn_create_record", "sn_update_record"],
    allowedTables: [
      "task",
      "incident",
      "incident_task",
      "problem",
      "problem_task",
      "change_request",
      "change_task",
      "task_ci",
      "cmdb_ci",
      "kb_knowledge",
      ...PEOPLE,
    ],
    writableTables: ["incident", "incident_task", "problem", "problem_task", "change_request", "change_task"],
    writeTools: ["generic", "comments"],
    instructions: `ServiceNow IT service management (incidents, problems, changes) as the signed-in user.
1. Record numbers (INC…, PRB…, CHG…, CTASK…): sn_get_record with just the number; sn_get_journal for its comments and work notes.
2. "How do I…" or known errors: sn_search_knowledge.
3. Lists and counts ("my open P1s", "changes this week"): sn_query / sn_aggregate on incident, problem or change_request.
4. Updates (if enabled): sn_add_comment (visible to the caller) or sn_add_work_note (internal); sn_update_record for
   state, assignment and other fields; sn_create_record for new incidents.
${COMMON_TIPS}`,
  },

  esc: {
    description: "Employee self-service: my requests, approvals, knowledge",
    tools: [...CORE, "sn_my_approvals", "sn_approve", "sn_reject", "sn_add_comment"],
    allowedTables: ["task", "sc_request", "sc_req_item", "sc_task", "incident", "sysapproval_approver", "kb_knowledge", ...PEOPLE],
    writeTools: ["comments", "approvals"],
    instructions: `ServiceNow employee self-service as the signed-in user: their requests, incidents, approvals and knowledge.
1. "How do I…": sn_search_knowledge first.
2. "What's the status of my request/ticket": sn_query on sc_req_item or incident with
   requested_for=javascript:gs.getUserID() (sc_req_item) or caller_id=javascript:gs.getUserID() (incident);
   sn_get_record and sn_get_journal for one record.
3. Approvals: sn_my_approvals, then sn_approve / sn_reject (reject needs a comment) if enabled.
4. Adding information to a ticket: sn_add_comment.
${COMMON_TIPS}`,
  },

  csm: {
    description: "Customer service: cases, accounts, SLAs, QBR decks",
    tools: [...CORE, "sn_customer_qbr", "sn_add_comment", "sn_add_work_note", "sn_create_record", "sn_update_record"],
    allowedTables: [
      "task",
      "sn_customerservice_*",
      "customer_account",
      "customer_contact",
      "csm_consumer",
      "task_sla",
      "contract_sla",
      "ast_contract",
      "kb_knowledge",
      ...PEOPLE,
    ],
    writableTables: ["sn_customerservice_case"],
    writeTools: ["generic", "comments"],
    instructions: `ServiceNow customer service management as the signed-in user: cases, accounts, contacts and SLAs.
1. Case numbers (CS…): sn_get_record with just the number; sn_get_journal for its history.
2. Account questions ("open cases for Acme", "SLA breaches this month"): find the account in customer_account, then
   sn_query / sn_aggregate on sn_customerservice_case or task_sla.
3. Quarterly business review / QBR deck for an account: sn_customer_qbr (returns a .pptx).
4. Updates (if enabled): sn_add_comment (customer-visible) or sn_add_work_note (internal); sn_update_record / sn_create_record on cases.
${COMMON_TIPS}`,
  },

  cmdb: {
    description: "CMDB: configuration items and their relationships (read-only)",
    tools: [...CORE, "sn_find_tables"],
    allowedTables: ["cmdb", "cmdb_ci*", "cmdb_rel_ci", "cmdb_rel_type", "task_ci", "kb_knowledge", ...PEOPLE],
    deniedTables: ["cmdb_ci_appl_secret"],
    writeTools: [],
    instructions: `ServiceNow CMDB (read-only) as the signed-in user: configuration items, their classes and relationships.
1. CI classes: sn_find_tables (e.g. "linux server" → cmdb_ci_linux_server), then sn_describe_table for its fields.
2. CIs: sn_query / sn_aggregate on the class table (cmdb_ci for all classes, sys_class_name to split by class).
3. Relationships: sn_query on cmdb_rel_ci with parent=<sys_id> or child=<sys_id>; fields parent.name, child.name, type.name.
4. Tasks affecting a CI: sn_query on task_ci with ci_item=<sys_id>.
${COMMON_TIPS}`,
  },
} satisfies Record<string, ProfileDefinition>;

export type ProfileName = keyof typeof DEFINITIONS;
export const PROFILES: Readonly<Record<ProfileName, ProfileDefinition>> = DEFINITIONS;
export const PROFILE_NAMES = Object.keys(PROFILES) as ProfileName[];

export const isProfileName = (name: string): name is ProfileName => Object.hasOwn(PROFILES, name);

/** Access settings a server is built from: the env config narrowed by a profile. */
export interface EffectiveAccess {
  allowedTables: TablePatterns | null;
  deniedTables: TablePatterns | null;
  writableTables: TablePatterns | null;
  deniedFields: readonly FieldRule[];
  writeTools: ReadonlySet<WriteToolGroup>;
}

/** Both patterns must match. `entries` lists the narrower side's entries, for error messages. */
function intersect(env: TablePatterns | null, profile: readonly string[] | undefined): TablePatterns | null {
  if (!profile) return env;
  const own = tablePatterns(profile);
  if (!env) return own;
  const entries = profile.filter((e) => e.endsWith("*") || env.matches(e));
  return { ...tablePatterns(entries), matches: (t) => own.matches(t) && env.matches(t) };
}

/** Either pattern matches. */
function union(env: TablePatterns | null, profile: readonly string[] | undefined): TablePatterns | null {
  if (!profile?.length) return env;
  return tablePatterns([...new Set([...(env?.entries ?? []), ...profile])]);
}

export function applyProfile(env: EffectiveAccess, profile: ProfileDefinition): EffectiveAccess {
  const writable = env.writableTables ? intersect(env.writableTables, profile.writableTables) : null;
  return {
    allowedTables: intersect(env.allowedTables, profile.allowedTables),
    deniedTables: union(env.deniedTables, profile.deniedTables),
    // No env writable tables means none: a profile can't add any. No overlap means none too.
    writableTables: writable?.entries.length ? writable : null,
    deniedFields: [...env.deniedFields, ...parseFieldRules("profile deniedFields", profile.deniedFields?.join(","))],
    writeTools: profile.writeTools ? new Set([...env.writeTools].filter((g) => profile.writeTools!.includes(g))) : env.writeTools,
  };
}
