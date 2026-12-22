import { z } from "zod";
import { searchText } from "../../helpers.ts";
import { READ, type RegisterTool } from "../shared.ts";

export const registerFindTables: RegisterTool = ({ tool, sn, config, policy }) => {
  tool(
    "sn_find_tables",
    {
      title: "Find ServiceNow tables",
      description: "Search ServiceNow tables by name or label. Returns [{ name, label, extends }].",
      inputSchema: {
        search: searchText.describe("Text to look for in the table name or label, e.g. server"),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: READ,
    },
    async ({ search, limit }) => {
      // Narrow the search to the allowlist in ServiceNow; the deny list is applied to the results.
      let allow = "";
      const allowed = config.allowedTables;
      if (allowed && !allowed.prefixes.includes("")) {
        const parts = [
          ...(allowed.exact.size ? [`nameIN${[...allowed.exact].join(",")}`] : []),
          ...allowed.prefixes.map((p) => `nameSTARTSWITH${p}`),
        ];
        allow = `${parts.join("^OR")}^`;
      }
      const rows: Array<Record<string, string>> = await sn("/api/now/table/sys_db_object", {
        params: {
          sysparm_query: `${allow}nameLIKE${search}^ORlabelLIKE${search}^ORDERBYname`,
          sysparm_fields: "name,label,super_class.name",
          sysparm_limit: limit,
        },
      });
      return rows
        .filter((r) => r.name && policy.canRead(r.name))
        .map((r) => ({ name: r.name, label: r.label, extends: r["super_class.name"] || undefined }));
    },
  );
};
