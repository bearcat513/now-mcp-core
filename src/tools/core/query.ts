import { z } from "zod";
import { DEFAULT_FIELDS, displayValue, fieldList, fieldName, tableName, truncateValues } from "../../helpers.ts";
import { encodedQuery, READ, type RegisterTool, type ToolContext } from "../shared.ts";

export const DEFAULT_FIELDS_NOTE = "No fields were requested, so a default set was returned. Pass fields for others.";

/** The fields to ask ServiceNow for: the caller's (checked against the policy) or the default set. */
export async function chooseFields(
  ctx: Pick<ToolContext, "policy">,
  table: string,
  fields: string[] | undefined,
): Promise<{ fields: string[]; defaulted: boolean }> {
  if (fields?.length) {
    await ctx.policy.assertFields(table, fields);
    return { fields, defaulted: false };
  }
  return { fields: await ctx.policy.allowedFields(table, DEFAULT_FIELDS), defaulted: true };
}

export const registerQuery: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_query",
    {
      title: "Query records",
      description:
        "Query records from an allowed table with an encoded query. Long text values are truncated. " +
        "Returns { count, offset, hasMore, records }.",
      inputSchema: {
        table: tableName,
        query: encodedQuery.optional(),
        fields: fieldList,
        order_by: fieldName.optional().describe("Field to sort by, e.g. sys_updated_on"),
        order_desc: z.boolean().default(false).describe("Sort descending (newest first for dates)"),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
        display_value: displayValue,
      },
      annotations: READ,
    },
    async ({ table, query, fields, order_by, order_desc, limit, offset, display_value }) => {
      policy.assertRead(table);
      await policy.assertQuery(table, query);
      if (order_by) await policy.assertFields(table, [order_by]);
      const chosen = await chooseFields(ctx, table, fields);

      const order = order_by ? `${order_desc ? "ORDERBYDESC" : "ORDERBY"}${order_by}` : "";
      const fullQuery = [query, order].filter(Boolean).join("^") || undefined;

      // Ask for one extra row to learn whether there is another page.
      const rows: unknown[] = await sn(`/api/now/table/${table}`, {
        params: {
          sysparm_query: fullQuery,
          sysparm_fields: chosen.fields.join(","),
          sysparm_limit: limit + 1,
          sysparm_offset: offset,
          sysparm_display_value: display_value,
        },
      });
      const records = truncateValues(await policy.stripDenied(table, rows.slice(0, limit)));
      return {
        count: records.length,
        offset,
        hasMore: rows.length > limit,
        ...(chosen.defaulted && { note: DEFAULT_FIELDS_NOTE }),
        records,
      };
    },
  );
};
