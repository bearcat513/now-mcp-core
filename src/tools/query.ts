import { z } from "zod";
import { displayValue, fieldList, run, tableName } from "../helpers.ts";
import { encodedQuery, READ, type RegisterTool } from "./shared.ts";

export const registerQuery: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_query",
    {
      title: "Query records",
      description: "Query records from an allowed table with an encoded query. Returns { count, offset, hasMore, records }.",
      inputSchema: {
        table: tableName,
        query: encodedQuery.optional(),
        fields: fieldList,
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        display_value: displayValue,
      },
      annotations: READ,
    },
    async ({ table, query, fields, limit, offset, display_value }) =>
      run(async () => {
        tables.assert(table);
        // Ask for one extra row to learn whether there is another page.
        const rows: unknown[] = await sn(`/api/now/table/${table}`, {
          params: {
            sysparm_query: query,
            sysparm_fields: fields?.join(","),
            sysparm_limit: limit + 1,
            sysparm_offset: offset,
            sysparm_display_value: display_value,
          },
        });
        const records = rows.slice(0, limit);
        return { count: records.length, offset, hasMore: rows.length > limit, records };
      }),
  );
};
