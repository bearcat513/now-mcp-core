import { sysId, tableName } from "../../helpers.ts";
import { fieldValues, type RegisterTool } from "../shared.ts";
import { assertWritableFields, writeSummary } from "../write-shared.ts";

export const registerUpdateRecord: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_update_record",
    {
      title: "Update a record",
      description:
        "Update fields on a record in a writable table (only the given fields change). Summarize the change and get the user's " +
        "confirmation before calling. Returns { table, sys_id, number, values } with the values as ServiceNow stored them.",
      inputSchema: { table: tableName, sys_id: sysId, values: fieldValues },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ table, sys_id, values }, call) => {
      policy.assertWrite(table);
      const keys = Object.keys(values);
      await assertWritableFields(ctx, table, keys);
      call.audit({ sys_id, fields: keys });
      const record = await sn(`/api/now/table/${table}/${sys_id}`, {
        method: "PATCH",
        body: values,
        params: { sysparm_display_value: "all", sysparm_fields: ["sys_id", "number", ...keys].join(",") },
      });
      return { ...writeSummary(table, record, keys), sys_id };
    },
  );
};
