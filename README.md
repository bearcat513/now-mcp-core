# servicenow-mcp

A small ServiceNow MCP server (Bun + Hono + the official MCP TypeScript SDK) that Microsoft 365 Copilot uses through a Copilot Studio agent. It forwards each caller's own ServiceNow OAuth token, so every call runs as the real user under ServiceNow ACLs. The server stores no tokens or sessions; the only state it keeps is a short-lived, per-caller cache of table metadata.

The full plan (ServiceNow OAuth, Azure Container Apps, Copilot Studio) is in [`notes/`](notes/Custom__ServiceNow-MCP-Copilot-Azure-Implementation-Guide.md). This repo covers Phase 0, the server itself. [`notes/RECOMMENDATIONS.md`](notes/RECOMMENDATIONS.md) tracks what has been improved and what's next.

## Status

**v0.2.0** (2026-12-10). 17 tools, served as one endpoint or as process-area [profiles](#profiles) (`itsm`, `esc`, `csm`, `cmdb`). 140 tests pass and `bun check` is clean. The read tools have been checked against a dev PDI.

- **Done:** every P0 and P1 item in the recommendations (dot-walk and field restrictions, `javascript:` allowlist, write allowlists, retries, actionable errors, per-caller rate limit, audit with `error_kind`), plus knowledge search, journals, approvals, the customer QBR deck and per-profile endpoints.
- **Deployment guides:** [Azure Container Apps](notes/Custom__ServiceNow-MCP-Copilot-Azure-Implementation-Guide.md) (the main plan) and [Coolify](notes/coolify_deployment.md) (self-hosted).
- **Next:** take the sample output out of git (the last open P1) and tag `v0.2.0` (no release tags exist yet, but the Azure guide deploys from one), then CI, graceful shutdown, a configurable ServiceNow timeout, a warning for unknown fields in encoded queries, update previews, and narrow write tools (resolve, assign). See [Suggested order](notes/RECOMMENDATIONS.md#suggested-order).

## Quick start

```bash
bun install
cp .env.example .env        # set SN_INSTANCE and credentials
bun run dev                 # http://localhost:3000, reloads on save
curl localhost:3000/health
bun run inspector           # Streamable HTTP → http://localhost:3000/mcp
```

To use it from Claude Code: `claude mcp add --transport http servicenow http://localhost:3000/mcp` (or `…/mcp/itsm` for one [profile](#profiles)). If `MCP_TOKEN` is set, add `--header "Authorization: Bearer $MCP_TOKEN"`. For Claude Desktop, see [notes/add-mcp-to-claude-desktop.md](notes/add-mcp-to-claude-desktop.md).

## Layout

| Path | What |
|---|---|
| `index.ts` | Entry point: loads config, logs warnings and startup, serves the app |
| `src/config.ts` | Env parsing and startup checks |
| `src/profiles.ts` | Process-area profiles (`itsm`, `esc`, `csm`, `cmdb`): tools, tables and instructions per endpoint |
| `src/patterns.ts` | Table and field patterns (`cmdb_ci_*`, `sys_user.mobile_phone`, `*.u_ssn`) |
| `src/servicenow.ts` | REST client: auth, User-Agent, timeout, retries on 429/503, `ServiceNowError` with a hint for the model |
| `src/metadata.ts` | Cached table hierarchy, dictionary, user language and number prefixes |
| `src/policy.ts` | Table/field access rules, dot-walk checks, encoded-query parsing, `javascript:` allowlist |
| `src/cache.ts` | TTL + LRU promise cache |
| `src/helpers.ts` | Zod identifier schemas, error classification, default fields, `tableHierarchy()` |
| `src/qbr.ts`, `src/qbr-deck.ts` | QBR period math, data shape and talking points; the .pptx builder (`pptxgenjs`) |
| `src/tools/` | `index.ts` has `createServer()`; `shared.ts` has the tool wrapper and record lookup, `write-shared.ts` the write checks; one folder per toolset: `core/` (discovery and generic reads), `records/` (generic writes), `journal/`, `approvals/`, `knowledge/`, `qbr/`, `development/` |
| `src/audit.ts` | Token-hash → user_name resolver and the audit line type |
| `src/rate-limit.ts` | Per-caller token bucket |
| `src/app.ts` | Hono app: `/health`, audit, auth, rate limit, stateless `/mcp` and `/mcp/<profile>` |
| `test/` | `bun test` suites against a mocked ServiceNow |
| `notes/` | Implementation guide, Coolify guide, recommendations, and sample output (QBR decks, a customer-health infographic) that is due to leave git ([F2](notes/RECOMMENDATIONS.md#17-profiles-and-repo-hygiene-srcprofilests-notes)). Not copied into the image. |

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `SN_INSTANCE` | required | `dev12345` or `https://contoso.service-now.com` |
| `SN_AUTH_MODE` | `service` | `user` forwards the caller's `Authorization: Bearer` token |
| `SN_USER` / `SN_PASSWORD` or `SN_TOKEN` | – | Service mode only |
| `SN_ALLOWED_TABLES` | all tables | Comma-separated names or prefix patterns (`cmdb_ci_*`). Always set it. |
| `SN_DENIED_TABLES` | none | Always blocked, even when the allowlist matches (e.g. `cmdb_ci_appl_secret`, `sys_*`) |
| `SN_DENIED_FIELDS` | none | `table.field`, `prefix*.field` or `*.field`. Never returned, queried, sorted, grouped or written. A rule on a parent table covers its children (`task.work_notes` covers `incident`). |
| `SN_READ_ONLY` | `true` | Master switch: `false` lets the tools in `SN_WRITE_TOOLS` register |
| `SN_WRITE_TOOLS` | `generic` | Write tool groups when writes are on: `generic` (create/update), `comments` (comments, work notes), `approvals` (approve, reject), `development` (the [development toolkit](#development-toolkit), served only at `/mcp/dev`; sub-production instances only) |
| `SN_WRITABLE_TABLES` | none | Tables the `generic` tools may write. Empty means `sn_create_record`/`sn_update_record` are not registered. |
| `MCP_RATE_LIMIT` | `120` | Tool calls per minute per caller token, per replica. `0` turns it off. |
| `MCP_PROFILES` | all | Comma-separated [profiles](#profiles) to serve, e.g. `itsm,esc`. `default` is the one at `/mcp`; leave it out to serve only the named endpoints. |
| `MCP_TOKEN` | – | Service mode only; required bearer token for `/mcp` |
| `PORT` | `3000` | `8080` in the container |

Startup prints a warning for risky or contradictory settings (no allowlist, generic writes with no writable tables, and so on).

### Access rules

- **Tables**: a table is readable when the allowlist matches it and the deny list doesn't.
- **Dot-walking** (`caller_id.email`, `assigned_to.manager.name`): when any table or field restriction is set, every hop is resolved through `sys_dictionary`. The call is refused if a hop lands on a table that isn't allowed or touches a denied field. This applies to `fields`, `query`, `order_by`, `group_by` and the aggregate fields. Callers need read access to `sys_dictionary` and `sys_db_object` to dot-walk; without it, dot-walked fields are refused (fail closed). Related-list conditions (`RLQUERY`) are refused while restrictions are set.
- **`javascript:` in queries** is limited to current-user and date helpers: `gs.getUserID()`, `gs.getUserName()`, `gs.getUser().getMyGroups()`, `getMyGroups()`, `gs.beginningOf…()`/`gs.endOf…()`, `gs.daysAgo(n)` and similar, and `gs.dateGenerate(…)`.
- **Purpose-built tools** follow the allowlist: `sn_search_knowledge` needs `kb_knowledge`, the approval tools need `sysapproval_approver`, and `sn_customer_qbr` needs `sn_customerservice_case` and `customer_account` (SLA figures are added when `task_sla` is allowed too). `sn_get_journal` and the comment tools need the record's table, and they read and write `sys_journal_field` and the journal fields without it being listed.
- **Writes**: generic writes need `SN_WRITABLE_TABLES`. Every key is checked against the dictionary first: unknown, read-only and denied fields are refused, because ServiceNow would otherwise ignore them silently. Comments and work notes only work on tables that extend `task`. Approve/reject only act on the current user's own pending approvals; delegated approvals are not included.

## Profiles

Each process area gets its own endpoint, with a small tool set (at most 21, enforced by `test/profiles.test.ts`), its own table allowlist and its own server instructions. In Copilot Studio, create one agent per process area and point it at that area's URL. All of them use the same OAuth connection.

| Endpoint | Profile | Tools (with every write group on) | Tables |
|---|---|---|---|
| `/mcp` | `default` | Everything the env config allows (up to 17) | Env allowlist |
| `/mcp/itsm` | IT service management | core + comment, work note, create/update (≤ 12) | incident, problem, change and their tasks, `task_ci`, `cmdb_ci`, people |
| `/mcp/esc` | Employee self-service | core + my approvals, approve, reject, comment (≤ 12) | requests/RITMs/catalog tasks, incident, approvals, people |
| `/mcp/csm` | Customer service | core + QBR, comment, work note, create/update (≤ 13) | `sn_customerservice_*`, accounts, contacts, SLAs, contracts, people |
| `/mcp/cmdb` | CMDB (read-only) | core + find tables (9) | `cmdb_ci*`, `cmdb_rel_ci`, `task_ci`, people |
| `/mcp/dev` | Story-driven development and configuration (sub-prod) | get record, query, journal, schema tools + the 15 `sn_dev_*` tools (21) | everything `SN_ALLOWED_TABLES` allows, minus credential tables |

Core (every profile): `sn_whoami`, `sn_get_record`, `sn_query`, `sn_aggregate`, `sn_get_journal`, `sn_search_knowledge`, `sn_describe_table`, `sn_get_choices`. "People" is `sys_user`, `sys_user_group`, `cmn_location`, `cmn_department` and `core_company`. All profiles also read `kb_knowledge`.

A profile can only **narrow** the env config, never widen it:
- its table allowlist is intersected with `SN_ALLOWED_TABLES`
- its denied tables and fields are added to `SN_DENIED_TABLES` / `SN_DENIED_FIELDS`
- its writable tables and write groups are intersected with `SN_WRITABLE_TABLES` / `SN_WRITE_TOOLS`
- `SN_READ_ONLY=true` still turns every write tool off

So, for example, `/mcp/csm` only gets `sn_create_record`/`sn_update_record` when `SN_WRITABLE_TABLES` includes `sn_customerservice_case`. When `MCP_PROFILES` names a profile whose writable tables don't overlap `SN_WRITABLE_TABLES`, startup warns about it.

All profiles share one process, metadata cache and per-caller rate limit. To isolate an area (its own scaling, network rules or env), run the same image as another Container App with `MCP_PROFILES=<name>`. `/health` and the startup log show each served profile's tools. To add a profile, add an entry to `PROFILES` in `src/profiles.ts`; the tests check that it stays at 21 tools or fewer and only names tools that exist.

## Tools

| Tool | What |
|---|---|
| `sn_get_record` | One record by number (`INC0010023`; the table is inferred from the prefix via `sys_number`) or by table + sys_id |
| `sn_query` | Records by encoded query, with `order_by`, paging and a default field set when `fields` is omitted |
| `sn_aggregate` | Counts, optionally grouped, plus `avg`/`sum`/`min`/`max` fields and a `having` filter |
| `sn_search_knowledge` | Knowledge search: the Knowledge Management API (`/api/sn_km_api`), falling back to a `123TEXTQUERY321` table search when that plugin isn't active |
| `sn_get_journal` | Comments and work notes for a record, newest first |
| `sn_my_approvals` | The current user's pending approvals |
| `sn_whoami` | The current user, with sys_id and groups |
| `sn_customer_qbr` | Quarterly business review deck (.pptx) for one customer account, built from `sn_customerservice_case` (and `task_sla` when allowed): volume trend, priority/category mix, SLA compliance, resolution time, open backlog and next steps vs. the previous quarter. Returns a JSON summary plus the file as an embedded resource (base64 `blob`). Needs `sn_customerservice_case` and `customer_account` in the allowlist. |
| `sn_find_tables`, `sn_describe_table`, `sn_get_choices` | Schema discovery. `sn_describe_table` filters with `search`, `include_inherited` and `types`. `sn_get_choices` uses the user's language. |
| `sn_add_comment`, `sn_add_work_note` | Write group `comments` |
| `sn_approve`, `sn_reject` | Write group `approvals`; reject needs a comment |
| `sn_create_record`, `sn_update_record` | Write group `generic`, limited to `SN_WRITABLE_TABLES`. Return `{ table, sys_id, number, values }`. |

### Development toolkit

Served only at `/mcp/dev` (never at `/mcp`). The full how-to (setup, roles, workflow, prompts, troubleshooting) is in [`notes/developer-toolset.md`](notes/developer-toolset.md). Point it at a **sub-production** instance whose stories (`rm_story`) are synced from production, and the agent can build a story's requirements, track its work in scrum tasks and package it in update sets. The read tools appear whenever `rm_story` and `sys_update_set` are readable; the write tools need `SN_READ_ONLY=false` and `development` in `SN_WRITE_TOOLS`. They don't use `SN_WRITABLE_TABLES`: each tool writes only its own tables (scrum tasks, story work notes, update sets, the caller's own `sys_user_preference` rows, any application file, meaning any table extending `sys_metadata` except ACLs, plus attachments on them and `sys_update_xml` when moving changes), still within `SN_ALLOWED_TABLES`/`SN_DENIED_TABLES`.

| Tool | What |
|---|---|
| `sn_dev_get_story` | The story's requirements and acceptance criteria, its scrum tasks, journal and the update sets named after it |
| `sn_dev_context` | Current application scope and update set, with warnings (Default, scope mismatch), in-progress update sets, scope search |
| `sn_dev_create_scrum_tasks` / `sn_dev_update_scrum_task` | Plan and track the work: typed tasks (analysis, coding, documentation, testing), states, remaining hours, work notes. Retries skip tasks that already exist. |
| `sn_dev_create_update_set` | `<STORY> - <scope> - <title>` in the target scope; returns an existing in-progress one rather than a duplicate; can join a batch and become current |
| `sn_dev_switch_context` | Scope and update set switched together in one call (by update set, or by scope + story); writes only the preferences that differ; refuses Default, closed and other-scope update sets |
| `sn_dev_batch_update_sets` | Make update sets (any scopes) children of a batch parent; refuses cycles and closed sets |
| `sn_dev_save_artifact` | Create or update any application file (any `sys_metadata` table: scripts, UI policies, properties, tables, fields, notifications, catalog items, portals, themes, widgets, CSS…) in a scope; switches context first, refuses other scopes' records, then verifies the record's scope and which update set captured it. ACLs are excluded (they need `security_admin` elevation). |
| `sn_dev_delete_artifact` | Delete an application file in its scope and verify the `DELETE` was captured |
| `sn_dev_attach_file` | Copy an attachment (e.g. from the story) or upload content onto an application file, or into an image field such as a portal or theme logo |
| `sn_dev_move_updates` | Move customer updates (e.g. from Default) into the story's update set; checks scope and state first |
| `sn_dev_review_update_set` | Per set in a batch: updates by type and findings (empty, other-scope updates, DELETEs, several authors, collisions with other in-progress sets) |
| `sn_dev_record_test_steps` | Manual test plan (acceptance criteria, preconditions, test data, steps with expected results, negative cases, rollback) saved to the testing scrum task and a story work note |
| `sn_dev_attach_run_log` | Attach a `.txt` log of the agent's run to the story: summary, every action in order with its result, files changed, decisions, open items, plus the story's scrum tasks and every change captured in its update sets; adds a work note naming the file |
| `sn_dev_complete_update_set` | Completes an update set or a whole batch from its base; refuses batch children, Default and empty sets |

Switching works the way the application and update set pickers do: it sets the caller's `apps.current_app`, `sys_update_set` and `updateSetForScope<scope>` preferences, which every new REST session reads. The integration user (service mode) or the signed-in user (user mode) needs the developer roles for the scopes involved (`admin` or the app's delegated developer roles) and read access to `sys_update_xml`.

Deletes are limited to application files. Long text values are truncated (2,000 characters in records, 4,000 in journal entries). Appendix A of the guide has the full parameter reference.

## Audit log

Each `tools/call` writes one JSON line to stdout:

```json
{"ts":"…","event":"tool_call","profile":"itsm","user_name":"abel.tuter","tool":"sn_update_record","table":"incident","status":200,
 "is_error":false,"sys_id":"…","fields":["short_description"],"ms":412}
```

`status` is the HTTP status of `/mcp`, which is 200 even when the tool failed. Use `is_error` and `error_kind` (`invalid_input`, `auth`, `acl`, `not_found`, `rate_limit`, `bad_request`, `timeout`, `network`, `upstream`, `mcp_rate_limit`, `unauthorized`), and `sn_status` for the ServiceNow HTTP status. Writes log the record's `sys_id` and the field **names**, never the values. Tokens are never logged.

## Checks

```bash
bun test        # unit + HTTP tests, mocked ServiceNow
bun check       # type check
docker build -t snow-mcp .
```
