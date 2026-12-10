import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Config } from "../config.ts";
import type { SnClient } from "../servicenow.ts";
import { makeTableGuard } from "../helpers.ts";
import type { RegisterTool, ToolContext } from "./shared.ts";
import { registerFindTables } from "./find-tables.ts";
import { registerDescribeTable } from "./describe-table.ts";
import { registerGetChoices } from "./get-choices.ts";
import { registerQuery } from "./query.ts";
import { registerGetRecord } from "./get-record.ts";
import { registerAggregate } from "./aggregate.ts";
import { registerWhoami } from "./whoami.ts";
import { registerCreateRecord } from "./create-record.ts";
import { registerUpdateRecord } from "./update-record.ts";

export const SERVER_INSTRUCTIONS = `Tools for reading (and, if enabled, writing) ServiceNow data as the signed-in user.
Workflow:
1. sn_find_tables – find the right table (e.g. "server" -> cmdb_ci_server)
2. sn_describe_table – learn its fields, types and references
3. sn_get_choices – look up valid values for choice fields like state
4. sn_query / sn_get_record / sn_aggregate – read data
5. sn_create_record / sn_update_record – write data (only when enabled; confirm with the user first)
Tips: always pass fields and keep limit small. Use sn_aggregate for counts. Use sn_whoami or
javascript:gs.getUserID() in encoded queries for "me"/"my". Invalid field names in an encoded query are
silently ignored by ServiceNow, so check names with sn_describe_table.`;

const READ_TOOLS: RegisterTool[] = [
  registerFindTables,
  registerDescribeTable,
  registerGetChoices,
  registerQuery,
  registerGetRecord,
  registerAggregate,
  registerWhoami,
];

const WRITE_TOOLS: RegisterTool[] = [registerCreateRecord, registerUpdateRecord];

export function createServer(sn: SnClient, config: Pick<Config, "readOnly" | "allowedTables">): McpServer {
  const server = new McpServer(
    { name: "servicenow-mcp", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );
  const ctx: ToolContext = { sn, config, tables: makeTableGuard(config.allowedTables) };

  for (const register of READ_TOOLS) register(server, ctx);
  if (!config.readOnly) for (const register of WRITE_TOOLS) register(server, ctx);

  return server;
}
