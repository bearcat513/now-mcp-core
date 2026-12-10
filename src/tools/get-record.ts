import { displayValue, fieldList, run, sysId, tableName } from "../helpers.ts";
import { READ, type RegisterTool } from "./shared.ts";

export const registerGetRecord: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_get_record",
    {
      title: "Get a record",
      description: "Get one record by sys_id. To look up by number, use sn_query with query number=INC0010023.",
      inputSchema: { table: tableName, sys_id: sysId, fields: fieldList, display_value: displayValue },
      annotations: READ,
    },
    async ({ table, sys_id, fields, display_value }) =>
      run(async () => {
        tables.assert(table);
        return sn(`/api/now/table/${table}/${sys_id}`, {
          params: { sysparm_fields: fields?.join(","), sysparm_display_value: display_value },
        });
      }),
  );
};
