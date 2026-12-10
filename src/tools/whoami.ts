import { run } from "../helpers.ts";
import { READ, type RegisterTool } from "./shared.ts";

export const registerWhoami: RegisterTool = (server, { sn }) => {
  server.registerTool(
    "sn_whoami",
    {
      title: "Current ServiceNow user",
      description: "Returns the ServiceNow user the current session is acting as.",
      inputSchema: {},
      annotations: READ,
    },
    async () =>
      run(async () => {
        const [user] = await sn<unknown[]>("/api/now/table/sys_user", {
          params: {
            sysparm_query: "sys_id=javascript:gs.getUserID()",
            sysparm_fields: "user_name,name,email,title,department",
            sysparm_display_value: "true",
            sysparm_limit: 1,
          },
        });
        if (!user) throw new Error("Could not resolve the current user (javascript: queries may be blocked)");
        return user;
      }),
  );
};
