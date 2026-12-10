import { display, raw, ToolInputError } from "../helpers.ts";
import type { ToolContext } from "./shared.ts";

/** Fields that ServiceNow manages itself; writes to them are refused. */
const SYSTEM_FIELDS = new Set(["sys_id", "sys_created_on", "sys_created_by", "sys_updated_on", "sys_updated_by", "sys_mod_count", "sys_class_name"]);

/**
 * Checks every key against the table's dictionary before writing: ServiceNow silently ignores unknown
 * fields, which would let the model report a change that never happened.
 */
export async function assertWritableFields(ctx: Pick<ToolContext, "meta" | "policy">, table: string, keys: string[]) {
  const { fields } = await ctx.meta.fields(table);
  const unknown: string[] = [];
  const readOnly: string[] = [];
  const denied: string[] = [];
  for (const k of keys) {
    const f = fields.get(k);
    if (!f) unknown.push(k);
    else if (f.read_only || SYSTEM_FIELDS.has(k)) readOnly.push(k);
    else if (await ctx.policy.isFieldDenied(table, k)) denied.push(k);
  }
  const problems = [
    unknown.length && `not fields on ${table}: ${unknown.join(", ")} (check names with sn_describe_table)`,
    readOnly.length && `read-only: ${readOnly.join(", ")}`,
    denied.length && `blocked by SN_DENIED_FIELDS: ${denied.join(", ")}`,
  ].filter(Boolean);
  if (problems.length) throw new ToolInputError(`Nothing was written. Fields ${problems.join("; ")}.`);
}

/** Turns a write response (sysparm_display_value=all) into { table, sys_id, number?, values }. */
export function writeSummary(table: string, record: Record<string, unknown> | undefined, keys: string[]) {
  const values: Record<string, unknown> = {};
  for (const k of keys) if (record && k in record) values[k] = display(record[k]);
  const number = record ? raw(record.number) : undefined;
  return {
    table,
    sys_id: record ? String(raw(record.sys_id) ?? "") : "",
    ...(number ? { number } : {}),
    values,
  };
}
