# servicenow-mcp

A small ServiceNow MCP server (Bun + Hono + the official MCP TypeScript SDK) that Microsoft 365 Copilot uses through a Copilot Studio agent. It forwards each caller's own ServiceNow OAuth token, so every call runs as the real user under ServiceNow ACLs. The server stores no tokens or sessions.

The full plan (ServiceNow OAuth, Azure Container Apps, Copilot Studio) is in [`notes/`](notes/Custom__ServiceNow-MCP-Copilot-Azure-Implementation-Guide.md). This repo covers Phase 0, the server itself.

## Quick start

```bash
bun install
cp .env.example .env        # set SN_INSTANCE and credentials
bun run dev                 # http://localhost:3000, reloads on save
curl localhost:3000/health
bun run inspector           # Streamable HTTP → http://localhost:3000/mcp
```

To use it from Claude Code: `claude mcp add --transport http servicenow http://localhost:3000/mcp`

## Layout

| Path | What |
|---|---|
| `index.ts` | Entry point: loads config, logs startup, serves the app |
| `src/config.ts` | Env parsing and startup checks |
| `src/servicenow.ts` | REST client: adds auth, throws `ServiceNowError` on non-2xx, returns `result` |
| `src/helpers.ts` | Zod identifier schemas, table allowlist, `run()`, `tableHierarchy()` |
| `src/tools/` | `index.ts` has `createServer()`; one file per MCP tool, shared schemas in `shared.ts` |
| `src/audit.ts` | Token-hash → user_name resolver for audit lines |
| `src/app.ts` | Hono app: `/health`, auth, audit middleware, stateless `/mcp` |
| `test/` | `bun test` suites against a mocked ServiceNow |

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `SN_INSTANCE` | required | `dev12345` or `https://contoso.service-now.com` |
| `SN_AUTH_MODE` | `service` | `user` forwards the caller's `Authorization: Bearer` token |
| `SN_USER` / `SN_PASSWORD` or `SN_TOKEN` | – | Service mode only |
| `SN_READ_ONLY` | `true` | `false` registers `sn_create_record` and `sn_update_record` |
| `SN_ALLOWED_TABLES` | all tables | Comma-separated allowlist. Always set it. |
| `MCP_TOKEN` | – | Service mode only; required bearer token for `/mcp` |
| `PORT` | `3000` | `8080` in the container |

## Tools

`sn_find_tables`, `sn_describe_table`, `sn_get_choices`, `sn_query`, `sn_get_record`, `sn_aggregate`, `sn_whoami`, plus `sn_create_record` and `sn_update_record` when writes are on. There is no delete tool. See Appendix A of the guide.

## Checks

```bash
bun test        # unit + HTTP tests, mocked ServiceNow
bun check       # type check
docker build -t snow-mcp .
```
