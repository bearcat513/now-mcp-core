import { run, tableName } from "../helpers.ts";
import { fieldValues, type RegisterTool } from "./shared.ts";

export const registerCreateRecord: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_create_record",
    {
      title: "Create a record",
      description: "Create a record. Summarize the values and get the user's confirmation before calling.",
      inputSchema: { table: tableName, values: fieldValues },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ table, values }) =>
      run(async () => {
        tables.assert(table);
        return sn(`/api/now/table/${table}`, { method: "POST", body: values, params: { sysparm_display_value: "true" } });
      }),
  );
};
