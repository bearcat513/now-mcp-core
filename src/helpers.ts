import { z } from "zod";
import { ServiceNowError, type SnClient } from "./servicenow.ts";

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

export const recordNumber = z
  .string()
  .regex(/^[A-Za-z]{2,12}\d{3,12}$/, "record number, e.g. INC0010023")
  .transform((s) => s.toUpperCase())
  .describe("Record number, e.g. INC0010023, CHG0030001, RITM0010001, KB0000012");

export const displayValue = z
  .enum(["true", "false", "all"])
  .default("true")
  .describe("true = labels, false = raw values, all = both");

export const fieldList = z
  .array(fieldName)
  .max(50)
  .optional()
  .describe("Fields to return. If omitted, a short default set is returned (number, short_description, state, ...).");

/** Free text that goes into an encoded query: `^` would start a new condition. */
export const searchText = z
  .string()
  .min(2)
  .max(80)
  .regex(/^[^^=\n\r]+$/, "must not contain ^, = or newlines");

/** An input problem the model can fix; reported as a tool error without calling ServiceNow. */
export class ToolInputError extends Error {}

export type ErrorKind =
  | "invalid_input"
  | "auth"
  | "acl"
  | "not_found"
  | "rate_limit"
  | "bad_request"
  | "timeout"
  | "network"
  | "upstream"
  | "internal";

/** Classifies an error for the audit log. */
export function describeError(err: unknown): { kind: ErrorKind; snStatus?: number; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof ToolInputError) return { kind: "invalid_input", message };
  if (err instanceof ServiceNowError) {
    const s = err.status;
    const kind: ErrorKind =
      s === 0
        ? err.timedOut
          ? "timeout"
          : "network"
        : s === 401
          ? "auth"
          : s === 403
            ? "acl"
            : s === 404
              ? "not_found"
              : s === 429
                ? "rate_limit"
                : s === 400
                  ? "bad_request"
                  : "upstream";
    return { kind, snStatus: s, message };
  }
  return { kind: "internal", message };
}

/** Fields returned when the caller doesn't ask for any; ServiceNow skips names a table doesn't have. */
export const DEFAULT_FIELDS = [
  "sys_id",
  "number",
  "name",
  "short_description",
  "state",
  "priority",
  "assigned_to",
  "sys_updated_on",
];

const MAX_TEXT = 2000;

/** Shortens long string values (descriptions, notes) so one record can't flood the model's context. */
export function truncateValues<T>(value: T, max = MAX_TEXT): T {
  if (typeof value === "string") {
    return (value.length > max ? `${value.slice(0, max)}…[truncated]` : value) as T;
  }
  if (Array.isArray(value)) return value.map((v) => truncateValues(v, max)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, truncateValues(v, max)])) as T;
  }
  return value;
}

/** Picks a display value out of a sysparm_display_value=all field ({ value, display_value }) or a plain value. */
export function display(v: unknown): unknown {
  if (v && typeof v === "object" && "display_value" in v) return (v as { display_value: unknown }).display_value;
  return v;
}

/** Picks the raw value out of a sysparm_display_value=all field or a plain value. */
export function raw(v: unknown): unknown {
  if (v && typeof v === "object" && "value" in v) return (v as { value: unknown }).value;
  return v;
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
