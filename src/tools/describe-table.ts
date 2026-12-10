import { run, tableHierarchy, tableName } from "../helpers.ts";
import { READ, type RegisterTool } from "./shared.ts";

type DictRow = {
  name: string;
  element: string;
  column_label: string;
  "internal_type.name": string;
  "reference.name": string;
  mandatory: string;
  read_only: string;
};

export const registerDescribeTable: RegisterTool = (server, { sn, tables }) => {
  server.registerTool(
    "sn_describe_table",
    {
      title: "Describe a ServiceNow table",
      description:
        "List a table's fields, including inherited ones (e.g. incident -> task). Returns { table, hierarchy, fields: [{ name, label, type, reference?, mandatory?, read_only?, definedOn }] }.",
      inputSchema: { table: tableName },
      annotations: READ,
    },
    async ({ table }) =>
      run(async () => {
        tables.assert(table);
        const hierarchy = await tableHierarchy(sn, table);
        const rows: DictRow[] = await sn("/api/now/table/sys_dictionary", {
          params: {
            sysparm_query: `nameIN${hierarchy.join(",")}^elementISNOTEMPTY^internal_type!=collection`,
            sysparm_fields: "name,element,column_label,internal_type.name,reference.name,mandatory,read_only",
            sysparm_limit: 2000,
          },
        });
        // A field defined on a child table overrides the parent's definition.
        const rank = (t: string) => hierarchy.indexOf(t);
        rows.sort((a, b) => rank(a.name) - rank(b.name));
        const seen = new Set<string>();
        const fields = [];
        for (const r of rows) {
          if (seen.has(r.element)) continue;
          seen.add(r.element);
          fields.push({
            name: r.element,
            label: r.column_label,
            type: r["internal_type.name"],
            ...(r["reference.name"] && { reference: r["reference.name"] }),
            ...(r.mandatory === "true" && { mandatory: true }),
            ...(r.read_only === "true" && { read_only: true }),
            definedOn: r.name,
          });
        }
        fields.sort((a, b) => a.name.localeCompare(b.name));
        return { table, hierarchy, fields };
      }),
  );
};
