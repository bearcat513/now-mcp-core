import { z } from "zod";
import { displayValue, fieldName, run, tableName } from "../helpers.ts";
import { encodedQuery, READ, type RegisterTool } from "./shared.ts";

export const registerAggregate: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_aggregate",
    {
      title: "Count records",
      description:
        'Count records, optionally grouped (e.g. open incidents by priority). Use this for "how many" questions. Returns { count } or { groups: [{ count, <field>: value }] }.',
      inputSchema: {
        table: tableName,
        query: encodedQuery.optional(),
        group_by: z.array(fieldName).max(5).optional().describe("Fields to group by"),
        display_value: displayValue,
      },
      annotations: READ,
    },
    async ({ table, query, group_by, display_value }) =>
      run(async () => {
        tables.assert(table);
        const result: any = await sn(`/api/now/stats/${table}`, {
          params: {
            sysparm_count: true,
            sysparm_query: query,
            sysparm_group_by: group_by?.join(","),
            sysparm_display_value: display_value,
          },
        });
        if (!group_by?.length) return { count: Number(result?.stats?.count ?? 0) };
        const groups = (Array.isArray(result) ? result : []).map((g: any) => {
          const row: Record<string, unknown> = { count: Number(g?.stats?.count ?? 0) };
          for (const f of g?.groupby_fields ?? []) {
            row[f.field] = display_value === "false" ? f.value : (f.display_value ?? f.value);
          }
          return row;
        });
        groups.sort((a: any, b: any) => b.count - a.count);
        return { groups };
      }),
  );
};
