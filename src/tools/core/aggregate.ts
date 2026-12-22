import { z } from "zod";
import { displayValue, fieldName, tableName } from "../../helpers.ts";
import { encodedQuery, READ, type RegisterTool } from "../shared.ts";

const STATS = ["avg", "sum", "min", "max"] as const;
const statFields = (what: string) =>
  z.array(fieldName).max(10).optional().describe(`Fields to ${what}`);

/** Stats API values are strings; turn numeric ones into numbers and leave dates and labels alone. */
const num = (v: unknown) => (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : v);

function statsOf(stats: any, wanted: ReadonlySet<string>) {
  const out: Record<string, unknown> = { count: Number(stats?.count ?? 0) };
  for (const s of STATS) {
    if (!wanted.has(s) || !stats?.[s]) continue;
    out[s] = Object.fromEntries(Object.entries(stats[s]).map(([k, v]) => [k, num(v)]));
  }
  return out;
}

export const registerAggregate: RegisterTool = ({ tool, sn, policy }) => {
  tool(
    "sn_aggregate",
    {
      title: "Count and summarize records",
      description:
        'Count records, optionally grouped (e.g. open incidents by priority), and compute avg/sum/min/max of fields. Use this for "how many", ' +
        '"average", "oldest" questions. Returns { count, avg?, sum?, min?, max? } or { groups: [{ count, <field>: value, avg?, ... }] }.',
      inputSchema: {
        table: tableName,
        query: encodedQuery.optional(),
        group_by: z.array(fieldName).max(5).optional().describe("Fields to group by"),
        avg_fields: statFields("average, e.g. [\"reassignment_count\"]"),
        sum_fields: statFields("sum"),
        min_fields: statFields("take the minimum of, e.g. [\"opened_at\"] for the oldest"),
        max_fields: statFields("take the maximum of"),
        having: z
          .object({
            aggregate: z.enum(["count", "avg", "sum", "min", "max"]),
            field: fieldName.describe("Field the aggregate applies to (any field, e.g. sys_id, for count)"),
            operator: z.enum([">", ">=", "<", "<=", "=", "!="]),
            value: z.number(),
          })
          .optional()
          .describe("Keep only groups matching this, e.g. { aggregate: count, field: sys_id, operator: >, value: 5 }"),
        display_value: displayValue,
      },
      annotations: READ,
    },
    async ({ table, query, group_by, avg_fields, sum_fields, min_fields, max_fields, having, display_value }) => {
      policy.assertRead(table);
      await policy.assertQuery(table, query);
      await policy.assertFields(table, [
        ...(group_by ?? []),
        ...(avg_fields ?? []),
        ...(sum_fields ?? []),
        ...(min_fields ?? []),
        ...(max_fields ?? []),
        ...(having ? [having.field] : []),
      ]);
      const wanted = new Set<string>(
        Object.entries({ avg: avg_fields, sum: sum_fields, min: min_fields, max: max_fields })
          .filter(([, f]) => f?.length)
          .map(([s]) => s),
      );

      const result: any = await sn(`/api/now/stats/${table}`, {
        params: {
          sysparm_count: true,
          sysparm_query: query,
          sysparm_group_by: group_by?.join(","),
          sysparm_avg_fields: avg_fields?.join(","),
          sysparm_sum_fields: sum_fields?.join(","),
          sysparm_min_fields: min_fields?.join(","),
          sysparm_max_fields: max_fields?.join(","),
          sysparm_having: having ? `${having.aggregate}^${having.field}^${having.operator}^${having.value}` : undefined,
          sysparm_display_value: display_value,
        },
      });
      if (!group_by?.length) return statsOf(result?.stats, wanted);

      const groups = (Array.isArray(result) ? result : []).map((g: any) => {
        const row: Record<string, unknown> = statsOf(g?.stats, wanted);
        for (const f of g?.groupby_fields ?? []) {
          row[f.field] =
            display_value === "false"
              ? f.value
              : display_value === "all"
                ? { value: f.value, display_value: f.display_value ?? f.value }
                : (f.display_value ?? f.value);
        }
        return row;
      });
      groups.sort((a: any, b: any) => b.count - a.count);
      return { groups };
    },
  );
};
