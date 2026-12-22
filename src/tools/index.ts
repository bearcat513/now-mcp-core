import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { TtlCache } from "../cache.ts";
import { makeMetadata } from "../metadata.ts";
import { makePolicy } from "../policy.ts";
import { VERSION, type SnClient } from "../servicenow.ts";
import { applyProfile, DEFAULT_PROFILE, PROFILES, type ProfileName } from "../profiles.ts";
import { makeToolRegistrar, type AuditSink, type RegisterTool, type ServerConfig, type ToolContext } from "./shared.ts";
import { registerFindTables } from "./core/find-tables.ts";
import { registerDescribeTable } from "./core/describe-table.ts";
import { registerGetChoices } from "./core/get-choices.ts";
import { registerQuery } from "./core/query.ts";
import { registerGetRecord } from "./core/get-record.ts";
import { registerAggregate } from "./core/aggregate.ts";
import { registerWhoami } from "./core/whoami.ts";
import { registerCreateRecord } from "./records/create-record.ts";
import { registerUpdateRecord } from "./records/update-record.ts";
import { registerAddComment, registerAddWorkNote, registerGetJournal } from "./journal/journal.ts";
import { APPROVAL_TABLE, registerApprove, registerMyApprovals, registerReject } from "./approvals/approvals.ts";
import { KB_TABLE, registerSearchKnowledge } from "./knowledge/knowledge.ts";
import { ACCOUNT_TABLE, CASE_TABLE, registerCustomerQbr } from "./qbr/customer-qbr.ts";
import { STORY_TABLE, UPDATE_SET_TABLE } from "./development/shared.ts";
import {
  registerDevAttachRunLog,
  registerDevCreateScrumTasks,
  registerDevGetStory,
  registerDevRecordTestSteps,
  registerDevUpdateScrumTask,
} from "./development/story.ts";
import {
  registerDevBatchUpdateSets,
  registerDevCompleteUpdateSet,
  registerDevContext,
  registerDevCreateUpdateSet,
  registerDevReviewUpdateSet,
  registerDevSwitchContext,
} from "./development/update-sets.ts";
import { registerDevAttachFile, registerDevDeleteArtifact, registerDevMoveUpdates, registerDevSaveArtifact } from "./development/artifacts.ts";

export const SERVER_INSTRUCTIONS = `Tools for reading (and, if enabled, writing) ServiceNow data as the signed-in user.
Workflow:
1. Record numbers (INC0010023, CHG…, RITM…, KB…): sn_get_record with just the number; sn_get_journal for its comments/work notes
2. "How do I…" questions: sn_search_knowledge
3. Pending approvals: sn_my_approvals
   Customer QBR / quarterly review deck for an account: sn_customer_qbr (returns a .pptx)
4. Otherwise: sn_find_tables to find the table, sn_describe_table for its fields, sn_get_choices for values of choice fields like state,
   then sn_query / sn_aggregate to read
5. Writes (only when enabled): sn_add_comment / sn_add_work_note, sn_approve / sn_reject, sn_create_record / sn_update_record.
   Always show the user exactly what will change and get their confirmation first.
Tips: pass fields to sn_query and keep limit small. Use sn_aggregate for counts and averages. Use sn_whoami or
javascript:gs.getUserID() in encoded queries for "me"/"my". Invalid field names in an encoded query are
silently ignored by ServiceNow, so check names with sn_describe_table.`;

export interface CreateServerOptions {
  /** Process-area profile (see src/profiles.ts); the default profile when omitted. */
  profile?: ProfileName;
  /** Metadata cache shared across requests; a fresh one is used when omitted. */
  cache?: TtlCache;
  /** Separates callers in the shared cache (a token hash in user mode). */
  cacheNamespace?: string;
  /** Receives per-call audit details, keyed by JSON-RPC request id. */
  onCall?: AuditSink;
}

export function createServer(sn: SnClient, config: ServerConfig, opts: CreateServerOptions = {}): McpServer {
  const profile = PROFILES[opts.profile ?? DEFAULT_PROFILE];
  const server = new McpServer(
    { name: "servicenow-mcp", version: VERSION },
    { instructions: profile.instructions ?? SERVER_INSTRUCTIONS },
  );
  registerTools(sn, config, opts, makeToolRegistrar(server, opts.onCall));
  return server;
}

/** The tools a profile registers under this config, without building a server. */
export function toolNames(config: ServerConfig, profile: ProfileName = DEFAULT_PROFILE): string[] {
  const names: string[] = [];
  const noServiceNow = (() => Promise.reject(new Error("not connected"))) as unknown as SnClient;
  registerTools(noServiceNow, config, { profile }, (name) => void names.push(name));
  return names;
}

function registerTools(sn: SnClient, envConfig: ServerConfig, opts: CreateServerOptions, register: ToolContext["tool"]) {
  const profile = PROFILES[opts.profile ?? DEFAULT_PROFILE];
  const config: ServerConfig = { ...envConfig, ...applyProfile(envConfig, profile) };
  const allowedNames = profile.tools ? new Set(profile.tools) : null;
  const meta = makeMetadata(sn, opts.cache, opts.cacheNamespace);
  const policy = makePolicy(config, meta);
  const tool: ToolContext["tool"] = (name, def, handler) => {
    if (!allowedNames || allowedNames.has(name)) register(name, def, handler);
  };
  const ctx: ToolContext = { sn, config, meta, policy, tool };

  const tools: RegisterTool[] = [
    registerFindTables,
    registerDescribeTable,
    registerGetChoices,
    registerQuery,
    registerGetRecord,
    registerAggregate,
    registerWhoami,
    registerGetJournal,
  ];
  // Purpose-built tools appear only when their table is allowed.
  if (policy.canRead(KB_TABLE)) tools.push(registerSearchKnowledge);
  if (policy.canRead(APPROVAL_TABLE)) tools.push(registerMyApprovals);
  if (policy.canRead(CASE_TABLE) && policy.canRead(ACCOUNT_TABLE)) tools.push(registerCustomerQbr);

  const writes = config.readOnly ? new Set() : config.writeTools;
  if (writes.has("generic") && config.writableTables) tools.push(registerCreateRecord, registerUpdateRecord);
  if (writes.has("comments")) tools.push(registerAddComment, registerAddWorkNote);
  if (writes.has("approvals") && policy.canRead(APPROVAL_TABLE)) tools.push(registerApprove, registerReject);

  // The development toolkit is served only by profiles that opt in (the dev profile), never at /mcp.
  if (profile.toolkits?.includes("development") && policy.canRead(STORY_TABLE) && policy.canRead(UPDATE_SET_TABLE)) {
    tools.push(registerDevGetStory, registerDevContext, registerDevReviewUpdateSet);
    if (writes.has("development")) {
      tools.push(
        registerDevCreateScrumTasks,
        registerDevUpdateScrumTask,
        registerDevCreateUpdateSet,
        registerDevSwitchContext,
        registerDevBatchUpdateSets,
        registerDevSaveArtifact,
        registerDevDeleteArtifact,
        registerDevAttachFile,
        registerDevMoveUpdates,
        registerDevRecordTestSteps,
        registerDevAttachRunLog,
        registerDevCompleteUpdateSet,
      );
    }
  }

  for (const r of tools) r(ctx);
}
