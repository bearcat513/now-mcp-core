import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { SnClient } from "../servicenow.ts";
import { describeError, plainFieldName, ToolInputError, type ErrorKind } from "../helpers.ts";
import type { Metadata } from "../metadata.ts";
import type { Policy } from "../policy.ts";

export type ServerConfig = Pick<
  Config,
  "baseUrl" | "readOnly" | "allowedTables" | "deniedTables" | "writableTables" | "deniedFields" | "writeTools"
>;

/** Per-call details the audit log adds to its line for this call. */
export interface CallAudit {
  ms?: number;
  error_kind?: ErrorKind;
  sn_status?: number;
  /** For writes: the record written and the names (never values) of the fields set. */
  sys_id?: string;
  fields?: string[];
}

export interface CallInfo {
  audit(details: Pick<CallAudit, "sys_id" | "fields">): void;
}

export interface ToolDefinition<S extends z.ZodRawShape> {
  title: string;
  description: string;
  inputSchema: S;
  annotations: ToolAnnotations;
}

export type ToolHandler<S extends z.ZodRawShape> = (args: z.infer<z.ZodObject<S>>, call: CallInfo) => Promise<unknown>;

export interface ToolContext {
  sn: SnClient;
  config: ServerConfig;
  meta: Metadata;
  policy: Policy;
  /** Registers a tool whose handler returns data (sent as JSON) or throws (sent as a tool error). */
  tool<S extends z.ZodRawShape>(name: string, def: ToolDefinition<S>, handler: ToolHandler<S>): void;
}

export type RegisterTool = (ctx: ToolContext) => void;

export type AuditSink = (requestId: string | number, details: CallAudit) => void;

/** Return this from a handler to send MCP content as-is (e.g. a file) instead of the default JSON text. */
export class RawToolResult {
  constructor(readonly result: CallToolResult) {}
}

export function makeToolRegistrar(server: McpServer, onCall?: AuditSink): ToolContext["tool"] {
  return (name, def, handler) => {
    const callback = async (args: any, extra: { requestId: string | number }): Promise<CallToolResult> => {
      const started = performance.now();
      const details: CallAudit = {};
      try {
        const result = await handler(args, { audit: (d) => Object.assign(details, d) });
        if (result instanceof RawToolResult) return result.result;
        return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
      } catch (err) {
        const { kind, snStatus, message } = describeError(err);
        details.error_kind = kind;
        if (snStatus !== undefined) details.sn_status = snStatus;
        return { isError: true, content: [{ type: "text", text: message }] };
      } finally {
        details.ms = Math.round(performance.now() - started);
        onCall?.(extra.requestId, details);
      }
    };
    server.registerTool(name, def, callback as any);
  };
}

export const READ = { readOnlyHint: true, openWorldHint: true } as const;

export const fieldValues = z
  .record(plainFieldName, z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .refine((v) => Object.keys(v).length > 0, "values must not be empty")
  .describe('Field -> value, e.g. { "short_description": "VPN down", "urgency": "2" }');

export const encodedQuery = z.string().max(4000).describe("Encoded query, e.g. active=true^priority=1");

/** Splits INC0010023 into its prefix, INC. */
export const numberPrefix = (number: string) => /^[A-Z]+/.exec(number)![0];

/**
 * Finds a record from { table?, sys_id?, number? }. With a number and no table, the table is inferred
 * from the number's prefix. Checks the table against the read policy.
 */
export async function resolveTarget(
  ctx: ToolContext,
  target: { table?: string; sys_id?: string; number?: string },
): Promise<{ table: string; sys_id: string; number?: string }> {
  const { table, sys_id, number } = target;
  if (Boolean(sys_id) === Boolean(number)) throw new ToolInputError("Pass exactly one of sys_id or number.");
  if (sys_id) {
    if (!table) throw new ToolInputError("table is required with sys_id.");
    ctx.policy.assertRead(table);
    return { table, sys_id };
  }

  const found = await findByNumber(ctx, table, number!, async () => ["sys_id", "number"], "false");
  return { table: found.table, sys_id: String(found.record.sys_id), number: String(found.record.number ?? number) };
}

/** The allowed tables a record number could be in: the given table, or those using its prefix. */
export async function candidateTables(ctx: Pick<ToolContext, "meta" | "policy">, table: string | undefined, number: string) {
  if (table) {
    ctx.policy.assertRead(table);
    return [table];
  }
  const prefix = numberPrefix(number);
  const all = await ctx.meta.tablesForPrefix(prefix);
  if (!all.length) throw new ToolInputError(`Don't know which table uses the prefix ${prefix}. Pass table as well.`);
  const allowed = all.filter(ctx.policy.canRead);
  if (!allowed.length) throw new ToolInputError(`${prefix} numbers belong to ${all.join(", ")}, which is not allowed.`);
  return allowed;
}

/** Fetches a record by number in one call per candidate table, with the fields `fieldsFor` picks for that table. */
export async function findByNumber(
  ctx: ToolContext,
  table: string | undefined,
  number: string,
  fieldsFor: (table: string) => Promise<string[]>,
  display_value: string,
): Promise<{ table: string; record: Record<string, unknown> }> {
  const tables = await candidateTables(ctx, table, number);
  for (const t of tables) {
    const fields = await fieldsFor(t);
    const rows: Array<Record<string, unknown>> = await ctx.sn(`/api/now/table/${t}`, {
      params: {
        sysparm_query: `number=${number}`,
        sysparm_fields: [...new Set(["sys_id", ...fields])].join(","),
        sysparm_display_value: display_value,
        sysparm_limit: 1,
      },
    });
    if (rows[0]) return { table: t, record: rows[0] };
  }
  throw new ToolInputError(`No record ${number} found in ${tables.join(", ")} (or the user can't see it).`);
}
