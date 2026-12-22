import { displayValue, fieldList, recordNumber, sysId, tableName, ToolInputError, truncateValues } from "../../helpers.ts";
import { chooseFields, DEFAULT_FIELDS_NOTE } from "./query.ts";
import { findByNumber, READ, type RegisterTool } from "../shared.ts";

export const registerGetRecord: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_get_record",
    {
      title: "Get a record",
      description:
        "Get one record by number, e.g. INC0010023, CHG0030001, RITM0010001, KB0000012 (the table is inferred from the prefix, " +
        "so table can be left out), or by sys_id with table. Returns { table, record }; long text values are truncated.",
      inputSchema: {
        table: tableName.optional().describe("Table name, e.g. incident. Required with sys_id."),
        sys_id: sysId.optional(),
        number: recordNumber.optional(),
        fields: fieldList,
        display_value: displayValue,
      },
      annotations: READ,
    },
    async ({ table, sys_id, number, fields, display_value }) => {
      if (Boolean(sys_id) === Boolean(number)) throw new ToolInputError("Pass exactly one of sys_id or number.");
      let defaulted = false as boolean; // set inside fieldsFor
      const fieldsFor = async (t: string) => {
        const chosen = await chooseFields(ctx, t, fields);
        defaulted = chosen.defaulted;
        return chosen.fields;
      };

      let found: { table: string; record: unknown };
      if (number) {
        found = await findByNumber(ctx, table, number, fieldsFor, display_value);
      } else {
        if (!table) throw new ToolInputError("table is required with sys_id.");
        policy.assertRead(table);
        const record = await sn(`/api/now/table/${table}/${sys_id}`, {
          params: { sysparm_fields: (await fieldsFor(table)).join(","), sysparm_display_value: display_value },
        });
        found = { table, record };
      }

      const [clean] = await policy.stripDenied(found.table, [found.record]);
      return { table: found.table, ...(defaulted && { note: DEFAULT_FIELDS_NOTE }), record: truncateValues(clean) };
    },
  );
};
