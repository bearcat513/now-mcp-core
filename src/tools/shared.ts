import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { SnClient } from "../servicenow.ts";
import { makeTableGuard, plainFieldName } from "../helpers.ts";

export type ToolContext = {
  sn: SnClient;
  config: Pick<Config, "readOnly" | "allowedTables">;
  tables: ReturnType<typeof makeTableGuard>;
};

export type RegisterTool = (server: McpServer, ctx: ToolContext) => void;

export const READ = { readOnlyHint: true, openWorldHint: true } as const;

export const fieldValues = z
  .record(plainFieldName, z.union([z.string(), z.number(), z.boolean(), z.null()]))
  .refine((v) => Object.keys(v).length > 0, "values must not be empty")
  .describe('Field -> value, e.g. { "short_description": "VPN down", "urgency": "2" }');

export const encodedQuery = z.string().max(4000).describe("Encoded query, e.g. active=true^priority=1");
