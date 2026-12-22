# Recommendations

Suggested changes to the existing server and new features to add, based on a review of `src/`, `test/` and the implementation guide in `notes/`. Each item says **what** to do, **why** it matters for a Copilot-driven agent, and **where** in the code it goes.

**Priority key**
- **P0**: correctness or security gap. Fix before a wider rollout.
- **P1**: large gain in answer quality or operability for little effort.
- **P2**: worth doing once the pilot is stable.
- **P3**: nice to have, or only needed for clients other than Copilot Studio.

**Status key**: ✅ done · ◐ partly done (see the notes below) · no mark = open.

## Status (2026-12-10, v0.2.0)

All P0 and P1 items are done. A few cheap P2/P3 items were done along the way: A4, A6, C4, Q3, Q4, R2, G3, D3 and V3. Since then, process-area **profiles** (§1.7, F1) and a QBR deck tool (`sn_customer_qbr`, not in the original list) have shipped, and a [Coolify deployment guide](coolify_deployment.md) was added. 140 tests pass, `bun check` is clean, and the read tools were checked against the dev PDI.

Re-checked against the code on 2026-12-15: there are no code changes since v0.2.0, and the tool counts, profiles, config and limits in the README and guides match the source. `v0.2.0` hasn't been tagged in git yet, although the Azure guide (§6.1) deploys from that tag.

Open: every earlier P0 and P1 item is closed. One new P1 turned up in this review: F2 (sample QBR decks and a customer-health infographic are committed to git). The remaining work is P2/P3; see [Suggested order](#suggested-order).

Decisions made while implementing:
- **S1**: every dot-walk hop is resolved through `sys_dictionary` (cached) and must land on an allowed table. Checks run only when some table or field restriction is configured, so an unrestricted server makes no extra calls. Without read access to `sys_dictionary`, dot-walked fields are refused (fail closed). `RLQUERY` is refused while restrictions are set.
- **S5**: `SN_WRITABLE_TABLES` defaults to none. With generic writes on and no writable tables, `sn_create_record`/`sn_update_record` aren't registered and startup logs a warning. **Breaking change** for anyone already running with `SN_READ_ONLY=false`.
- **W1/W2**: a new `SN_WRITE_TOOLS` (`generic`, `comments`, `approvals`; default `generic`) picks the write groups. `SN_READ_ONLY=false` is still the master switch. Comment and approval tools don't need `SN_WRITABLE_TABLES`. Comments only work on `task` tables, and approvals only on the user's own pending ones.
- **N1** is folded into `sn_get_record`, which takes `number` and infers the table from `sys_number`, with a built-in prefix map as fallback. The model has one less tool to choose between.
- **N2** uses the Knowledge Management API and falls back to a `123TEXTQUERY321` table search on 400/403/404. The dev PDI doesn't have the KM API plugin, so only the fallback has been checked live. The KM response mapping is covered by a mocked test only.
- **F1 profiles**: each process area (`itsm`, `esc`, `csm`, `cmdb`) is served at `/mcp/<name>` with its own tools, tables and instructions, for one Copilot Studio agent per area. A profile can only narrow the env config. The 20-tool cap per profile is enforced by a test. Audit lines carry `profile`.
- **A2**: tool handlers report `error_kind`, `sn_status`, per-call `ms` and write details to the audit middleware in memory, keyed by JSON-RPC id. Nothing extra goes to the client.

Partly done (◐):
- **S4**: prefix patterns and `SN_DENIED_TABLES` are done. The optional "table and its children" form isn't.
- **M1**: `sys_id` and groups are done. Roles are left out on purpose, because `sys_user_has_role` is on the guide's keep-out list.
- **K1**: the image is pinned to `oven/bun:1.4.5` and `@types/bun` to `1.4.5`. It isn't pinned by digest yet.
- **K3**: tests added for redirects, timeouts, `display_value: "all"`, dot-walking, retries and rate limits. JSON-RPC batches and `MAX_ENTRIES` eviction are still untested.
- **K6**: the guide is updated for v0.2.0: profiles, all 17 tools in Appendix A, the §11.1 KQL and alerts, and `glide.invalid_query.returns_no_rows` (S6) in §4.4. Only the CHANGELOG is left.
- **N9**: hierarchy, dictionary, user language and number prefixes are cached per caller (token hash) for 10 minutes. Choice lists aren't cached.

---

## Part 1: Changes to existing features

### 1.1 Audit logging (`src/app.ts`, `src/audit.ts`)

| # | Pri | Recommendation |
|---|---|---|
| A1 ✅ | **P0** | **Tool errors are invisible to the guide's error KQL.** `status` (`src/app.ts:74`) is the HTTP status, which is `200` for almost every JSON-RPC response, including tool calls that failed at ServiceNow. The guide's §11.1 query counts `status >= 400`, so ServiceNow 401/403/429 errors never show up. Fix the KQL to use `is_error`, and add the fields below so alerts can tell the error types apart. |
| A2 ✅ | P1 | **Record the ServiceNow outcome per call.** Add `sn_status` (the upstream HTTP status from `ServiceNowError.status`, `0` for a network or timeout failure) and `error_kind` (`auth`, `acl`, `rate_limit`, `not_found`, `timeout`, `validation`, `upstream`). One way: have `run()` return the error metadata on the result's `_meta`, and have the audit middleware read it. This enables the guide's "auth failures spike" and "ServiceNow 429s" alerts, which can't be built today. |
| A3 ✅ | P1 | **Log what writes touched.** For `sn_create_record` / `sn_update_record`, log `sys_id` and the **field names** in `values` (never the values). ServiceNow's own audit has the values; this log should be enough to correlate. |
| A4 ✅ | P2 | **Per-call timing.** `ms` covers the whole HTTP request, so every call in a JSON-RPC batch gets the same number. Time each handler inside `run()` instead. |
| A5 | P2 | **Correlation ID.** Generate a `request_id` per `/mcp` request, include it in audit lines and error logs, and send it to ServiceNow as a header (for example `X-Request-ID`) so a Copilot conversation can be traced into the ServiceNow transaction log. |
| A6 ✅ | P2 | **Cache `unresolved` results briefly.** A failed user lookup is not cached, so a caller with a bad token triggers a second ServiceNow call on every request. Cache failures for about 60 s. |

### 1.2 ServiceNow client (`src/servicenow.ts`)

| # | Pri | Recommendation |
|---|---|---|
| C1 ✅ | P1 | **Retry 429 and 503 with backoff.** Honor `Retry-After` (capped at a few seconds), retry GETs only, at most 2 attempts. ServiceNow's inbound REST rate limits are recommended in the guide, so 429s will happen. |
| C2 ✅ | P1 | **Actionable error messages.** Map statuses to hints the model can act on: 401 → "the user's ServiceNow sign-in has expired; ask them to reconnect", 403 → "the user's roles/ACLs don't allow this", 404 → "no such record or table", 429 → "rate limited; try again shortly". The model currently sees only the raw ServiceNow text. |
| C3 | P2 | **Configurable timeout.** The client already takes a `timeoutMs` option, but nothing sets it, so every call uses `DEFAULT_TIMEOUT_MS` (30 s, `src/servicenow.ts:51`). Add `SN_TIMEOUT_MS` in `src/config.ts`, pass it through, and keep it below Copilot Studio's own tool timeout ⚠️ so the user gets a clear error instead of a generic failure. |
| C4 ✅ | P2 | **Identify the traffic.** Send a `User-Agent: servicenow-mcp/<version>` header so the MCP traffic is easy to filter in the ServiceNow transaction log and in REST rate-limit rules. |
| C5 | P3 | **Expose response headers.** The client returns only `result`, so `X-Total-Count` is lost. Return it (optionally) so `sn_query` can report a real total (see Q2). |

### 1.3 Input safety and the table allowlist (`src/helpers.ts`, `src/config.ts`, `src/tools/shared.ts`)

| # | Pri | Recommendation |
|---|---|---|
| S1 ✅ | **P0** | **Dot-walking bypasses `SN_ALLOWED_TABLES`.** `fieldName` (`src/helpers.ts:15`) allows up to 5 dot-walk hops in `fields` and `group_by`, and `query` is free text. A caller allowed only `incident` can read `caller_id.email`, `caller_id.mobile_phone`, `assigned_to.manager.name`, and so on from `sys_user`. ACLs are still the real boundary, but the allowlist is documented as a second layer and doesn't act as one here. Options, from simplest: (a) an env flag to disable dot-walking; (b) resolve each dot-walk hop through `sys_dictionary` (cached, see N9) and require each referenced table to be allowed; (c) a field denylist (see S3). |
| S2 ✅ | P1 | **Restrict `javascript:` in encoded queries.** The instructions tell the model to use `javascript:gs.getUserID()`, but any `javascript:` expression is passed to ServiceNow and runs there (within ServiceNow's query sandbox). Allow only a known set (`gs.getUserID()`, `gs.beginningOfToday()`, `gs.daysAgoStart(n)`, `gs.getUser().getMyGroups()`, and similar) and reject anything else with a clear message. |
| S3 ✅ | P1 | **Field denylist / redaction.** Add `SN_DENIED_FIELDS` (for example `sys_user.mobile_phone,sys_user.home_phone,*.u_ssn`). Strip denied fields from `fields`, from results (including dot-walked keys) and from `group_by`. ACLs often allow more than you'd want a chat assistant to repeat. |
| S4 ◐ | P1 | **Patterns in the allowlist.** CMDB has hundreds of classes; listing `cmdb_ci_server` doesn't allow `cmdb_ci_linux_server`. Support `cmdb_ci_*` style patterns, and optionally "this table and its children" (checked with `tableHierarchy`). Add `SN_DENIED_TABLES` that wins over the allowlist, so `sys_*` can be blocked even under a broad pattern. |
| S5 ✅ | P1 | **Separate write allowlist.** Add `SN_WRITABLE_TABLES` (default: none) and, optionally, writable fields per table. Turning writes on today makes every readable table writable. |
| S6 | P2 | **Warn on silently ignored query fields.** ServiceNow ignores unknown field names in encoded queries, so `actve=true` returns every record. Either parse the field names out of `query` and check them against the (cached) dictionary before calling, or document setting the instance property `glide.invalid_query.returns_no_rows=true` in the guide's Phase 1. Ideally both. |

### 1.4 Tools

#### `sn_query` (`src/tools/core/query.ts`)
| # | Pri | Recommendation |
|---|---|---|
| Q1 ✅ | P1 | **Default field set when `fields` is omitted.** Omitting `fields` returns every column (often 80+ on `task` tables), which wastes the model's context and invites it to repeat irrelevant data. When none are given, fall back to a short default (`number`, `short_description`, `state`, `priority`, `assigned_to`, `sys_updated_on`, `sys_id`, limited to fields that exist on the table), and say so in the result. |
| Q2 | P2 | **Optional total count.** Add `include_total: boolean` that returns `total` from `X-Total-Count` (needs C5). Saves a separate `sn_aggregate` call for "showing 10 of 143". |
| Q3 ✅ | P2 | **Explicit `order_by`.** Add `order_by: string` and `order_desc: boolean` parameters that append `ORDERBY`/`ORDERBYDESC`. Models often forget the encoded-query syntax for ordering, and unordered "latest incidents" results are wrong. |
| Q4 ✅ | P2 | **Truncate long text values.** Cap each string value (for example at 2,000 characters, with a `…[truncated]` marker) and add `max_chars` to override. `description` and `close_notes` can be very long. |

#### `sn_get_record` (`src/tools/core/get-record.ts`)
| # | Pri | Recommendation |
|---|---|---|
| R1 ✅ | P1 | **Look up by number.** Accept `number` as an alternative to `sys_id` (exactly one required). Users talk in `INC0010023`, not sys_ids, and today it takes an extra `sn_query` round trip. See N1 for inferring the table from the prefix. |
| R2 ✅ | P2 | **Same default fields and truncation as `sn_query`** (Q1, Q4). |

#### `sn_aggregate` (`src/tools/core/aggregate.ts`)
| # | Pri | Recommendation |
|---|---|---|
| G1 ✅ | P1 | **More than counts.** The Stats API also supports `sysparm_avg_fields`, `sysparm_sum_fields`, `sysparm_min_fields`, `sysparm_max_fields` and `sysparm_having`. Questions like "average time to resolve P1s this month" or "oldest open change" need them. |
| G2 | P2 | **Cap the number of groups.** Grouping by a high-cardinality field (such as `assigned_to` or `cmdb_ci`) can return thousands of rows. Return the top N (default 25) plus an `other` bucket and a `groupCount`. |
| G3 ✅ | P3 | **Fix `display_value: "all"`.** Line 35 returns only the label when `"all"` is passed. Return `{ value, display_value }` per group field, matching what `sn_query` does. |

#### `sn_describe_table` (`src/tools/core/describe-table.ts`)
| # | Pri | Recommendation |
|---|---|---|
| D1 ✅ | P1 | **Filter and trim the output.** `incident` returns over 150 fields. Add `search` (match on name or label), `include_inherited` (default true) and `types` filters, so the model can ask "which fields on incident mention 'resolution'". |
| D2 | P2 | **More metadata per field.** Add `max_length`, `default_value`, `choice` (whether it is a choice field, so the model knows to call `sn_get_choices`), and `dependent_on_field`. |
| D3 ✅ | P2 | **Say when results were truncated.** The dictionary query is capped at 2,000 rows (line 32) with no signal when the cap is reached. |

#### `sn_get_choices` (`src/tools/core/get-choices.ts`)
| # | Pri | Recommendation |
|---|---|---|
| H1 ✅ | P1 | **Pick the user's language.** Line 28 keeps the first label per value whatever its language, so a label can come back in German for an English user. Filter on `language` = the user's `preferred_language`, falling back to `en`. |
| H2 | P2 | **Dependent choices.** Return `dependent_value` and accept an optional `depends_on` filter (for example the `subcategory` choices for `category=network`). Without this, the model offers subcategories that don't fit the category. |

#### `sn_whoami` (`src/tools/core/whoami.ts`)
| # | Pri | Recommendation |
|---|---|---|
| M1 ◐ | P1 | **Return `sys_id` and group membership.** `sys_id` isn't in the field list (line 18), and "my team's incidents" needs the user's groups (`sys_user_grmember`). Add `groups: [{ sys_id, name }]` and, optionally, a summary of roles. |

#### `sn_create_record` / `sn_update_record`
| # | Pri | Recommendation |
|---|---|---|
| U1 ✅ | P1 | **Validate fields before writing.** ServiceNow silently ignores unknown fields on writes too, so the model reports success when nothing changed. Check `values` against the dictionary and reject unknown or `read_only` fields with the list of valid names. |
| U2 ✅ | P1 | **Return a short result.** Return `{ sys_id, number, table, changed: { field: newDisplayValue } }` rather than the whole record. |
| U3 | P2 | **Preview mode for updates.** Add `preview: true`, which returns `{ before, after }` for the given fields without writing. This lets the agent show an exact diff when it asks for confirmation. |
| U4 | P3 | **MCP elicitation for confirmation.** For clients that support elicitation, ask for confirmation in the protocol instead of relying only on the tool description ⚠️. Copilot Studio support is unconfirmed. |

### 1.5 Server and app (`src/app.ts`, `src/tools/index.ts`, `index.ts`)

| # | Pri | Recommendation |
|---|---|---|
| V1 ✅ | P1 | **Per-user rate limiting.** In user mode any bearer string is forwarded, and each tool call can trigger an extra ServiceNow lookup for the audit. Add a small in-memory token-bucket limiter keyed by token hash (per replica), configurable with `MCP_RATE_LIMIT`, so the server stays safe without APIM/Front Door. |
| V2 | P2 | **Disable individual tools.** `SN_DISABLED_TOOLS=sn_find_tables,sn_describe_table`. Copilot Studio can turn tools off too, but other clients can't. |
| V3 ✅ | P2 | **Version from `package.json`.** `version: "0.1.0"` is hard-coded (`src/tools/index.ts:41`). Read it from `package.json` and show it in `/health` and the startup log. |
| V4 | P2 | **Graceful shutdown.** Handle `SIGTERM` with `server.stop()` so in-flight ServiceNow calls finish when Container Apps replaces a revision. |
| V5 | P3 | **`/health` says less.** It returns the instance URL and modes to anyone (`src/app.ts:60`), now including each profile's tool list. Return `{ ok, version }` publicly and put the details behind `MCP_TOKEN` or a separate `/ready` probe. |
| V6 | P3 | **Structured tool output.** Add `outputSchema` and return `structuredContent` next to the text, for clients that support MCP structured results ⚠️. |

### 1.6 Packaging, tests and docs

| # | Pri | Recommendation |
|---|---|---|
| K1 ◐ | P1 | **Pin versions.** `FROM oven/bun:1` and `"@types/bun": "latest"` float. Pin the Bun image by version (ideally by digest) and pin `@types/bun`, in line with the guide's supply-chain row. |
| K2 | P2 | **Smaller image.** Build with `bun build --compile` in a builder stage and copy the binary into a distroless or slim base. Add a Dockerfile `HEALTHCHECK` for local runs. |
| K3 ◐ | P2 | **Test gaps.** No tests yet for: JSON-RPC batches in the audit middleware, `redirect: "manual"` (a 302 to a login page), client timeouts, `display_value: "all"`, the `MAX_ENTRIES` eviction in `audit.ts`, or the dot-walk allowlist bypass (S1, write the test first). |
| K4 | P2 | **Opt-in live tests.** A `bun test --test-name-pattern live` suite that runs against a PDI when `SN_LIVE_TEST=1`, covering the guide's §7 checks. It catches API differences between ServiceNow releases that the mock can't. |
| K5 | P2 | **CI.** A GitHub Actions workflow running `bun check`, `bun test` and `docker build` on every PR. |
| K6 ◐ | P3 | **Docs.** Fix the guide's §11.1 KQL (A1), document `glide.invalid_query.returns_no_rows` (S6), and add a CHANGELOG once tagged releases begin. |

### 1.7 Profiles and repo hygiene (`src/profiles.ts`, `notes/`)

| # | Pri | Recommendation |
|---|---|---|
| F1 ✅ | P1 | **Process-area profiles.** `/mcp/itsm`, `/mcp/esc`, `/mcp/csm`, `/mcp/cmdb`, plus `/mcp` for everything. Each has ≤ 20 tools, a narrower table allowlist and its own server instructions. Selected with `MCP_PROFILES`. |
| F2 | P1 | **Sample output is in git.** `notes/*.pptx` (three QBR decks) and `notes/customer-health-infographic.html` (account-level health figures) are generated from instance data. Even from a PDI, account names and case figures in a repo get copied around. Move them out of git (and out of history if the repo is ever shared), and add them to `.gitignore`. |
| F3 ✅ | P1 | **README link.** The README pointed at `RECOMMENDATIONS.md` in the repo root; it lives in `notes/`. Fixed, and the README now has a status section and the Coolify guide. |
| F4 | P2 | **Audit the table for number lookups.** The audit line's `table` comes from the `table` argument only, so `sn_get_record` by number (the most common call) and `sn_customer_qbr` log no table. Have the handler report the resolved table in `CallAudit`, like `sys_id`. |
| F5 | P2 | **Profiles from config.** Profiles are hard-coded in `src/profiles.ts`, so a new area (HR, SecOps, ITOM) or a different table set needs a code change and a release. Allow extra or overriding profiles from a JSON file (`MCP_PROFILES_FILE`), validated at startup with the same rules and the 20-tool test logic. |
| F6 | P2 | **Per-profile rate limit.** All profiles share one rate-limit bucket per caller. A chatty CMDB agent can starve the ESC agent for the same user. Key the bucket by `profile + token` (or allow `rateLimit` per profile). |
| F7 | P2 | **`sn_find_tables` in more profiles.** Only `cmdb` and `default` get it. ITSM and CSM instances often have custom task tables (`u_*`, scoped `x_*`); without it the model guesses table names. Add it to `itsm` and `csm`, still within the allowlist. |
| F8 | P3 | **Per-profile eval set.** Each profile's instructions steer tool choice. Extend X4 with a few questions per profile so a change to `COMMON_TIPS` or a profile's instructions can't silently break another. |

---

## Part 2: New features

Ordered roughly by value to a Copilot user. Read tools come first; write tools follow the guide's advice to prefer narrow, domain-specific tools over the generic `sn_update_record`.

### Read features

| # | Pri | Feature | Notes |
|---|---|---|---|
| N1 ✅ | **P1** | **`sn_lookup` by number** | Takes `INC0010023`, `CHG0030001`, `RITM0010001`, `KB0000012` and so on, resolves the prefix to a table with `sys_number` (cached), checks the allowlist and returns the record with default fields. One call replaces find-table → describe → query for the most common question. |
| N2 ✅ | **P1** | **`sn_search_knowledge`** | Searches knowledge articles with the Knowledge Management REST API (`/api/sn_km_api/knowledge/articles`), which respects user criteria and ranks by relevance, or with `123TEXTQUERY321` on `kb_knowledge` as a fallback. Returns title, number, snippet and link. "How do I…" is the most common Copilot question, and the generic `LIKE` query handles it poorly. |
| N3 ✅ | **P1** | **`sn_get_journal`** | Comments and work notes for a record from `sys_journal_field` (`element_id=<sys_id>`), newest first, with author and timestamp. Needed for "what's the latest on INC…?", and the fields don't come back usefully through `sn_query`. |
| N4 ✅ | **P1** | **`sn_my_approvals`** | Pending approvals for the current user (`sysapproval_approver`, `approver=me`, `state=requested`) with a summary of the item being approved. High-value Teams use case; pairs with W2. |
| N5 | P2 | **`sn_text_search`** | Keyword search across one or more allowed tables with `123TEXTQUERY321=` (Zing). Useful when the user doesn't know a number ("the ticket about the printer on floor 3"). |
| N6 | P2 | **`sn_list_attachments`** | Attachment metadata for a record (`/api/now/attachment?sysparm_query=table_sys_id=<id>`), with an optional text download for small `text/*` files under a size cap. |
| N7 | P2 | **`sn_get_related`** | Related records for a record: child tasks (`parent=<sys_id>`), affected CIs (`task_ci`) and, for CIs, relationships through the CMDB Instance API (`/api/now/cmdb/instance/{class}/{sys_id}`). Answers "what does this server depend on?" and "what else is affected?". The `cmdb` profile currently tells the model to query `cmdb_rel_ci` by hand; this would replace that. |
| N8 | P2 | **`sn_catalog_search`** | Search Service Catalog items through `/api/sn_sc/servicecatalog/items`, respecting catalog user criteria, and return each item's variables. First step towards ordering (W5). |
| N9 ◐ | P2 | **Metadata cache** | Per-replica LRU with TTL for `tableHierarchy`, dictionary rows, choices and `sys_number`. `sn_describe_table` and `sn_get_choices` currently make up to 10 sequential calls just to walk the hierarchy. Key the cache by token hash in user mode (or share it only for non-sensitive metadata such as hierarchy), so one user can't learn about tables they can't read. S1, S6 and U1 also depend on this. |
| N10 | P3 | **MCP resources and prompts** | Resources: table schema and choice lists (`servicenow://schema/{table}`), per guide §17.2. Prompts: "Summarize my open incidents", "Draft a change summary for CHG…". Useful for desktop clients; Copilot Studio mainly uses tools. |

### Write features (only when `SN_READ_ONLY=false`, each behind `SN_WRITABLE_TABLES`)

| # | Pri | Feature | Notes |
|---|---|---|---|
| W1 ✅ | **P1** | **`sn_add_comment` / `sn_add_work_note`** | Narrow tools that set only `comments` or `work_notes`. These are the safest, most-requested writes, and the narrow schema stops the model from touching other fields. |
| W2 ✅ | P1 | **`sn_approve` / `sn_reject`** | Act on a `sysapproval_approver` record the current user owns, with a required comment on reject. Pairs with N4. |
| W3 | P2 | **`sn_resolve_incident`** | Sets `state`, `close_code` and `close_notes` in one call, validating `close_code` against `sn_get_choices` first, as suggested in guide §17.1. |
| W4 | P2 | **`sn_assign`** | Assign a task to a user or group by name, resolving names to sys_ids and failing if more than one matches, so the model never guesses a sys_id. |
| W5 | P3 | **`sn_order_catalog_item`** | Order an item through the Service Catalog API with validated variables. Higher risk (it triggers fulfilment), so it should require U3/U4-style confirmation. |

### Platform and client support

| # | Pri | Feature | Notes |
|---|---|---|---|
| X1 | P2 | **OpenTelemetry tracing** | Spans per tool call and per ServiceNow request, exported to Application Insights. Shows where latency goes when Copilot reports timeouts. |
| X2 | P3 | **MCP OAuth discovery** | `/.well-known/oauth-protected-resource` pointing at the ServiceNow authorization server, so clients such as Claude Desktop and VS Code can connect in user mode (guide §17.3). |
| X3 | P3 | **stdio entry point** | `stdio.ts` that reuses `createServer()` with `StdioServerTransport`, for local use without running the HTTP server (guide §17.4). Log only to stderr. |
| X4 | P3 | **Tool-selection evals** | A small script that sends a fixed set of user questions ("how many P1s are open?", "what's the status of INC…?") through Claude against a PDI and checks which tools were called and with what arguments. Guards against regressions when tool descriptions change. |

---

## Suggested order

1. ~~**Before widening the pilot (P0):** S1 dot-walk bypass, A1 audit and KQL fix.~~ Done.
2. ~~**Quick wins (P1):** A2, C1, C2, S2–S5, Q1, R1/N1, G1, D1, H1, M1, U1, U2, V1, K1, N2, N3, N4.~~ Done.
3. ~~**Profiles:** F1.~~ Done.
4. **Now (small, P1):** F2 remove the sample decks and infographic from git, and tag `v0.2.0`. ~~F3~~ done.
5. **Operability before a wider pilot (P2):** K5 CI, V4 graceful shutdown (Container Apps and Coolify both do rolling replacements), C3 `SN_TIMEOUT_MS`, K2 Dockerfile `HEALTHCHECK` (the Coolify guide already suggests one), V5 trim `/health`, F4 table in audit lines, A5 correlation ID.
6. **Answer quality (P2):** S6 unknown query fields (cheap now that the dictionary is cached), G2 group cap, D2/H2 choice metadata, F7, N7 `sn_get_related` for the `cmdb` profile.
7. **Writes, carefully:** ~~S5, W1, W2~~ are done. Next: U3 preview, then W3/W4.
8. **Later:** finish the ◐ items, F5/F6 profile config, then the P3 client-support work (X2 OAuth discovery, X3 stdio) as other clients come into scope.
