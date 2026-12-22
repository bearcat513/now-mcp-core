import { z } from "zod";
import { tableName } from "../../helpers.ts";
import { READ, type RegisterTool } from "../shared.ts";

export const registerDescribeTable: RegisterTool = ({ tool, meta, policy }) => {
  tool(
    "sn_describe_table",
    {
      title: "Describe a ServiceNow table",
      description:
        "List a table's fields, including inherited ones (e.g. incident -> task). Use search/types to narrow big tables. " +
        "Returns { table, hierarchy, total, fields: [{ name, label, type, reference?, mandatory?, read_only?, definedOn }] }.",
      inputSchema: {
        table: tableName,
        search: z
          .string()
          .max(80)
          .optional()
          .describe("Only fields whose name or label contains this text (case-insensitive), e.g. resolution"),
        include_inherited: z.boolean().default(true).describe("false = only fields defined on this table itself"),
        types: z
          .array(z.string().regex(/^[a-z0-9_]{1,40}$/))
          .max(10)
          .optional()
          .describe("Only these field types, e.g. [\"reference\", \"glide_date_time\"]"),
      },
      annotations: READ,
    },
    async ({ table, search, include_inherited, types }) => {
      policy.assertRead(table);
      const info = await meta.fields(table);
      const needle = search?.toLowerCase();
      const fields = [];
      for (const f of info.fields.values()) {
        if (!include_inherited && f.definedOn !== table) continue;
        if (types?.length && !types.includes(f.type)) continue;
        if (needle && !f.name.toLowerCase().includes(needle) && !f.label?.toLowerCase().includes(needle)) continue;
        if (await policy.isFieldDenied(table, f.name)) continue;
        fields.push({
          name: f.name,
          label: f.label,
          type: f.type,
          ...(f.reference && { reference: f.reference }),
          ...(f.mandatory && { mandatory: true }),
          ...(f.read_only && { read_only: true }),
          definedOn: f.definedOn,
        });
      }
      fields.sort((a, b) => a.name.localeCompare(b.name));
      return {
        table,
        hierarchy: info.hierarchy,
        total: fields.length,
        ...(info.truncated && { truncated: true, note: "The dictionary has more fields than were read; use search to narrow." }),
        fields,
      };
    },
  );
};
