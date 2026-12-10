import { loadConfig } from "./src/config.ts";
import { createApp } from "./src/app.ts";

let config;
try {
  config = loadConfig(Bun.env);
} catch (err) {
  console.error(`servicenow-mcp: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

if (!config.allowedTables) {
  console.warn("servicenow-mcp: SN_ALLOWED_TABLES is not set; every table the caller can read is exposed");
}
console.log(
  JSON.stringify({
    event: "startup",
    instance: config.baseUrl,
    authMode: config.authMode,
    readOnly: config.readOnly,
    allowedTables: config.allowedTables ? [...config.allowedTables] : "all",
    port: config.port,
  }),
);

export default {
  port: config.port,
  fetch: createApp(config).fetch,
  // ServiceNow calls can take a while; Bun's default 10s idle timeout would cut them off.
  idleTimeout: 120,
};
