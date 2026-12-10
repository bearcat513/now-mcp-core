import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { SnClient } from "./servicenow.ts";

// Identifiers are interpolated into URLs and encoded queries, so they are strictly validated.
export const tableName = z
  .string()
  .regex(/^[a-z0-9_]{1,80}$/, "lowercase table name, e.g. incident or cmdb_ci_server")
  .describe("Table name, e.g. incident");

export const plainFieldName = z
  .string()
  .regex(/^[a-z0-9_]{1,80}$/, "field name, e.g. short_description");

export const fieldName = z
  .string()
  .regex(/^[a-z0-9_]{1,80}(\.[a-z0-9_]{1,80}){0,4}$/, "field name; dot-walking allowed, e.g. assigned_to.name");

export const sysId = z
  .string()
  .regex(/^[0-9a-f]{32}$/, "32-character hex sys_id")
  .describe("32-character sys_id");

export const displayValue = z
  .enum(["true", "false", "all"])
  .default("true")
  .describe("true = labels, false = raw values, all = both");

export const fieldList = z
  .array(fieldName)
  .max(50)
  .optional()
  .describe("Fields to return. Always pass this to keep responses small.");

/** Free text that goes into an encoded query: `^` would start a new condition. */
export const searchText = z
  .string()
  .min(2)
  .max(80)
  .regex(/^[^^=\n\r]+$/, "must not contain ^, = or newlines");

export class ToolInputError extends Error {}

export function makeTableGuard(allowed: ReadonlySet<string> | null) {
  return {
    isAllowed: (table: string) => allowed === null || allowed.has(table),
    assert(table: string) {
      if (allowed !== null && !allowed.has(table)) {
        throw new ToolInputError(`Table "${table}" is not allowed. Allowed tables: ${[...allowed].join(", ")}`);
      }
    },
  };
}

export type TableGuard = ReturnType<typeof makeTableGuard>;

/** Runs a tool handler and turns its result or error into an MCP tool result. */
export async function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    const result = await fn();
    return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}

const MAX_DEPTH = 10;

/** Returns [table, parent, grandparent, ...] by walking sys_db_object.super_class. */
export async function tableHierarchy(sn: SnClient, table: string): Promise<string[]> {
  const chain: string[] = [];
  let current: string | undefined = table;
  while (current && chain.length < MAX_DEPTH && !chain.includes(current)) {
    const rows: Array<Record<string, string>> = await sn("/api/now/table/sys_db_object", {
      params: {
        sysparm_query: `name=${current}`,
        sysparm_fields: "name,super_class.name",
        sysparm_limit: 1,
      },
    });
    const row = rows[0];
    if (!row) {
      if (chain.length === 0) {
        throw new ToolInputError(`Table "${table}" was not found, or you can't read sys_db_object. Try sn_find_tables.`);
      }
      break;
    }
    chain.push(current);
    current = row["super_class.name"] || undefined;
  }
  return chain;
}
