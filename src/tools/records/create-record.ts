import { tableName } from "../../helpers.ts";
import { fieldValues, type RegisterTool } from "../shared.ts";
import { assertWritableFields, writeSummary } from "../write-shared.ts";

export const registerCreateRecord: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_create_record",
    {
      title: "Create a record",
      description:
        "Create a record in a writable table. Summarize the values and get the user's confirmation before calling. " +
        "Returns { table, sys_id, number, values } with the values as ServiceNow stored them.",
      inputSchema: { table: tableName, values: fieldValues },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ table, values }, call) => {
      policy.assertWrite(table);
      const keys = Object.keys(values);
      await assertWritableFields(ctx, table, keys);
      call.audit({ fields: keys });
      const record = await sn(`/api/now/table/${table}`, {
        method: "POST",
        body: values,
        params: { sysparm_display_value: "all", sysparm_fields: ["sys_id", "number", ...keys].join(",") },
      });
      const summary = writeSummary(table, record, keys);
      call.audit({ sys_id: summary.sys_id });
      return summary;
    },
  );
};
