import { run, sysId, tableName } from "../helpers.ts";
import { fieldValues, type RegisterTool } from "./shared.ts";

export const registerUpdateRecord: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_update_record",
    {
      title: "Update a record",
      description:
        "Update fields on a record (only the given fields change). Summarize the change and get the user's confirmation before calling.",
      inputSchema: { table: tableName, sys_id: sysId, values: fieldValues },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ table, sys_id, values }) =>
      run(async () => {
        tables.assert(table);
        return sn(`/api/now/table/${table}/${sys_id}`, {
          method: "PATCH",
          body: values,
          params: { sysparm_display_value: "true" },
        });
      }),
  );
};
