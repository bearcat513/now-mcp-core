import { plainFieldName, run, tableHierarchy, tableName } from "../helpers.ts";
import { READ, type RegisterTool } from "./shared.ts";

export const registerGetChoices: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_get_choices",
    {
      title: "Get choice values",
      description:
        "List valid values for a choice field (e.g. incident.state). Checks parent tables automatically. Returns { definedOn, choices: [{ value, label }] }.",
      inputSchema: { table: tableName, field: plainFieldName.describe("Field name, e.g. state") },
      annotations: READ,
    },
    async ({ table, field }) =>
      run(async () => {
        tables.assert(table);
        for (const t of await tableHierarchy(sn, table)) {
          const rows: Array<Record<string, string>> = await sn("/api/now/table/sys_choice", {
            params: {
              sysparm_query: `name=${t}^element=${field}^inactive=false^ORDERBYsequence`,
              sysparm_fields: "value,label",
              sysparm_limit: 500,
            },
          });
          if (rows.length) {
            // sys_choice has one row per language; keep the first label per value.
            const byValue = new Map<string, string>();
            for (const r of rows) if (r.value !== undefined && !byValue.has(r.value)) byValue.set(r.value, r.label ?? "");
            return { definedOn: t, choices: [...byValue].map(([value, label]) => ({ value, label })) };
          }
        }
        return { definedOn: null, choices: [] };
      }),
  );
};
