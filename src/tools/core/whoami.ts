import { READ, type RegisterTool } from "../shared.ts";

export const registerWhoami: RegisterTool = ({ tool, sn }) => {
  tool(
    "sn_whoami",
    {
      title: "Current ServiceNow user",
      description:
        "Returns the ServiceNow user the current session is acting as, with their sys_id and groups. " +
        'Use the group sys_ids for "my team" questions, e.g. assignment_groupIN<ids>.',
      inputSchema: {},
      annotations: READ,
    },
    async () => {
      const [user] = await sn<Array<Record<string, unknown>>>("/api/now/table/sys_user", {
        params: {
          sysparm_query: "sys_id=javascript:gs.getUserID()",
          sysparm_fields: "sys_id,user_name,name,email,title,department",
          sysparm_display_value: "true",
          sysparm_limit: 1,
        },
      });
      if (!user) throw new Error("Could not resolve the current user (javascript: queries may be blocked)");

      try {
        const rows = await sn<Array<Record<string, string>>>("/api/now/table/sys_user_grmember", {
          params: {
            sysparm_query: "user=javascript:gs.getUserID()^ORDERBYgroup.name",
            sysparm_fields: "group,group.name",
            sysparm_limit: 100,
          },
        });
        const groups = rows.filter((r) => r.group).map((r) => ({ sys_id: r.group, name: r["group.name"] }));
        return { ...user, groups };
      } catch {
        return { ...user, groups: null, groups_note: "Group membership could not be read." };
      }
    },
  );
};
