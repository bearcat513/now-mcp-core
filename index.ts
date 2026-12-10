import { loadConfig } from "./src/config.ts";
import { createApp } from "./src/app.ts";
import { VERSION } from "./src/servicenow.ts";
import { toolNames } from "./src/tools/index.ts";

let config;
try {
  config = loadConfig(Bun.env);
} catch (err) {
  console.error(`servicenow-mcp: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

for (const warning of config.warnings) console.warn(`servicenow-mcp: ${warning}`);
console.log(
  JSON.stringify({
    event: "startup",
    version: VERSION,
    instance: config.baseUrl,
    authMode: config.authMode,
    readOnly: config.readOnly,
    writeTools: [...config.writeTools],
    allowedTables: config.allowedTables?.entries ?? "all",
    deniedTables: config.deniedTables?.entries ?? [],
    writableTables: config.writableTables?.entries ?? [],
    deniedFields: config.deniedFields.map((r) => r.source),
    rateLimitPerMinute: config.rateLimitPerMinute,
    profiles: Object.fromEntries(config.profiles.map((p) => [p, toolNames(config, p)])),
    port: config.port,
  }),
);

export default {
  port: config.port,
  fetch: createApp(config).fetch,
  // ServiceNow calls can take a while; Bun's default 10s idle timeout would cut them off.
  idleTimeout: 120,
};
