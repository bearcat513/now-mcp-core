import { z } from "zod";
import { run, searchText } from "../helpers.ts";
import { READ, type RegisterTool } from "./shared.ts";

export const registerFindTables: RegisterTool = (server, { sn, config, tables }) => {
  server.registerTool(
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
    async ({ search, limit }) =>
      run(async () => {
        const allow = config.allowedTables ? `nameIN${[...config.allowedTables].join(",")}^` : "";
        const rows: Array<Record<string, string>> = await sn("/api/now/table/sys_db_object", {
          params: {
            sysparm_query: `${allow}nameLIKE${search}^ORlabelLIKE${search}^ORDERBYname`,
            sysparm_fields: "name,label,super_class.name",
            sysparm_limit: limit,
          },
        });
        return rows
          .filter((r) => r.name && tables.isAllowed(r.name))
          .map((r) => ({ name: r.name, label: r.label, extends: r["super_class.name"] || undefined }));
      }),
  );
};
