# Running the MCP server on a ServiceNow control instance

This note looks at moving the whole server into a scoped app on a **control instance**: a ServiceNow instance that hosts the MCP endpoint as Scripted REST APIs and calls the **target** instances (where development happens) over the same REST APIs the server uses today. It covers the trade-offs, a project layout, and the setup on the control instance.

> **Status: design only.** Nothing here has been built or run on an instance. The ServiceNow SDK details (Fluent APIs, module support, the npm compatibility list) come from the SDK's own docs (`now-sdk explain`, SDK 4.15). The platform behaviour is general ServiceNow knowledge. Do the [spike](#spike-first) before you commit to a port.

## The idea

```
MCP client (Claude Code, Copilot, …)
   │  POST JSON-RPC, Authorization: Bearer <control-instance token>
   ▼
Control instance ── scoped app x_acme_mcp
   │  Scripted REST API /api/x_acme_mcp/mcp/{target}/{profile}
   │  JSON-RPC dispatch → tool registry → policy → target client
   │  sn_ws.RESTMessageV2, credentials from the platform credential store
   ▼
Target instance (sub-prod)
   Table API, Attachment API, sys_user_preference, sys_update_xml … (unchanged)
```

The architecture is the same as today: something outside the target instance, calling it over REST. Only the host changes, from a container to a ServiceNow instance. That's why the problems with running the server *on the instance it changes* don't apply here:

- **Context switching:** every outbound call opens a new session on the target, so the toolkit's preference-based switching still works.
- **Privileges on the control instance:** the control app only makes outbound REST calls, so it needs no cross-scope privileges there.
- **Not inside the target:** the toolkit can't edit its own handler, never lands in a story's update set, and isn't wiped when the target is cloned down from production.

## Pros

- **No infrastructure to run.** No container, TLS, image patching or secrets in environment variables. The platform provides availability, backups and upgrades.
- **Built-in identity for callers.** Users sign in to the control instance with its SSO or OAuth, and roles decide who can use which profile and target. `MCP_TOKEN` and token hashing for the audit log go away: the caller is just `gs.getUserName()`.
- **Credentials in the platform credential store.** Basic auth and OAuth profiles are stored encrypted and managed like any other integration's.
- **Config as records with history.** Allowlists, denied fields and write switches live on a target record instead of in `.env`, and changes to them are audited.
- **Several targets from one deployment.** Today one process serves one `SN_INSTANCE`. A control instance can serve every sub-prod instance, one URL per target.
- **Built-in operations features.** The audit log becomes a reportable table, REST API rate limit rules replace `src/rate-limit.ts`, and Table Cleaner handles retention.
- **Fits a ServiceNow team's way of working.** The app is a normal scoped app: built with the SDK, kept in git, installed with `now-sdk install`, owned by the platform team.
- **Less of a rewrite than it sounds.** SDK modules (`src/server/`) are TypeScript, support most ES2022 syntax, and can bundle some npm packages. `policy.ts`, `patterns.ts`, `profiles.ts`, the QBR math and most tool handlers are plain TypeScript and can move with small changes. The work concentrates at the edges (HTTP, the REST client, config, audit).

## Cons

- **Identity on the target is the hardest problem.** The caller's control-instance token isn't valid on the target. The options:
  - **Shared service account** in a Basic auth or OAuth profile. Simple, but every change on the target shows up as that account, which loses the per-user `sys_created_by` and update-set authorship that `user` mode gives today. Developers would share one current update set unless each target has several agent accounts.
  - **Per-user outbound OAuth.** Each developer authorizes the control instance against the target once, and ServiceNow stores a token per user (`RESTMessageV2.setRequestorProfile`). This keeps attribution but is the most setup, and token refresh has to be handled.
  - **An external identity provider trusted by both instances.** The cleanest result, but it's an identity project of its own.
- **The control instance becomes a high-value target.** It holds developer-level access to every target. Anyone who administers it can read the credential profiles, so they are effectively a developer everywhere. Keep its admin group small, and keep it out of clone flows (see [setup](#setup-on-the-control-instance)).
- **Runtime gaps.** The instance engine is not Node or Bun:
  - `fetch` and `AbortSignal` → `RESTMessageV2`, which is synchronous.
  - Retry backoff → scoped scripts may have no supported sleep, so retry immediately or not at all.
  - `class … extends Error` (`ServiceNowError`, `ToolInputError`) → built-in classes can't be subclassed, so use plain error objects with a `kind`.
  - `#private` fields (`TtlCache`) → not supported.
  - `Bun.CryptoHasher` → not needed once the caller is a real user.
  - `async`/`await` has only "basic" support, and async class methods are disallowed. This is spike item 1.
- **No MCP SDK.** `McpServer`, `@hono/mcp` and Hono don't run on the instance. You maintain the JSON-RPC dispatch yourself (`initialize`, `ping`, `tools/list`, `tools/call`, notifications) and follow MCP spec changes by hand.
- **Zod may not run there.** It isn't on the SDK's tested library list, and `ajv` is listed as unsupported. If Zod fails, generate the JSON Schemas at build time and validate by hand. That touches every tool.
- **The QBR deck doesn't port as-is.** `pptxgenjs` depends on `jszip`, which the SDK docs list as unsupported. Either rebuild the deck on `pizzip` (listed as supported; a substantial job) or have `sn_customer_qbr` return its data and attach a file some other way.
- **Performance.** Each `tools/call` is one inbound transaction that makes several synchronous outbound calls. `sn_dev_save_artifact` alone does dictionary checks, preference reads and writes, the write, and scope and capture checks. Nothing stays in memory between calls, so the metadata cache becomes a cache table or goes away. Inbound REST time limits apply, and heavy agent use competes with everything else running on the control instance.
- **Testing changes shape.** Modules that don't import `@servicenow/glide` stay testable with `bun test`. The edges (handler, client, audit) need ATF tests or a mocked `RESTMessageV2`.
- **Client sign-in is still manual.** The control instance can't serve OAuth discovery metadata at its origin, so MCP clients get a bearer token by hand (`--header`). Default token lifetime is 30 minutes. This is the same as `user` mode today.
- **Licensing.** Ask your ServiceNow account team whether instance-to-instance REST calls from scripts count toward any integration subscription. I haven't checked.

## When it's worth it

Do it when "nothing hosted outside ServiceNow" is a hard requirement, or when the platform team wants to own the agent gateway like any other app. If running a small container is acceptable, the current server already uses this architecture with a better runtime, a real MCP SDK and a full test suite. The deciding factor is usually identity: if a shared agent account per target is acceptable, the port is mostly mechanical. If per-user attribution on the target is required, plan for the outbound OAuth work first.

## Project structure

A ServiceNow SDK (Fluent) project in its own repo. Glide imports stay in `src/server/edge/`, so everything else remains plain TypeScript that `bun test` can run.

```
servicenow-mcp-control/
├── now.config.json                  # scope x_acme_mcp, jsLevel "latest" (ES2021+ mode)
├── package.json                     # @servicenow/sdk, @servicenow/glide; zod only if the spike passes (exact versions)
├── src/
│   ├── fluent/                      # metadata, *.now.ts
│   │   ├── api/mcp.now.ts           # RestApi: POST and GET /{target}/{profile}
│   │   ├── security/roles.now.ts    # x_acme_mcp.user, .developer, .admin
│   │   ├── security/acls.now.ts     # rest_endpoint ACL; record ACLs on the app's tables
│   │   ├── tables/target.now.ts     # x_acme_mcp_target: URL, credentials, policy per target
│   │   ├── tables/audit.now.ts      # x_acme_mcp_audit: one row per tools/call
│   │   ├── tables/cache.now.ts      # x_acme_mcp_cache: optional metadata cache with expiry
│   │   ├── properties.now.ts        # x_acme_mcp.max_rows, .request_timeout_ms, .audit_days
│   │   └── tests/                   # ATF: initialize, tools/list, a read, a refused write
│   └── server/                      # modules (TypeScript)
│       ├── edge/                    # the only files that import @servicenow/glide
│       │   ├── handler.ts           # process(request, response): HTTP ↔ JSON-RPC
│       │   ├── client.ts            # SnClient on RESTMessageV2 (replaces src/servicenow.ts)
│       │   ├── target-config.ts     # reads x_acme_mcp_target (replaces src/config.ts)
│       │   ├── audit.ts             # inserts x_acme_mcp_audit rows
│       │   └── cache.ts             # per-transaction Map, plus cache table if enabled
│       ├── mcp/
│       │   ├── dispatch.ts          # initialize, ping, tools/list, tools/call, errors
│       │   └── registry.ts          # ctx.tool(): replaces makeToolRegistrar/McpServer.registerTool
│       ├── policy.ts  patterns.ts  profiles.ts  metadata.ts  helpers.ts   # from src/, small changes
│       └── tools/{core,records,journal,approvals,knowledge,development,qbr}/ # from src/tools/
├── scripts/gen-tool-schemas.ts      # bun: Zod → JSON Schema at build time (only if Zod won't run on the instance)
└── test/                            # bun test for everything outside edge/
```

### The REST API

```ts
// src/fluent/api/mcp.now.ts
import '@servicenow/sdk/global'
import { Acl, RestApi } from '@servicenow/sdk/core'
import { handlePost, handleGet } from '../../server/edge/handler'
import { mcpUser } from '../security/roles.now'

const mcpAcl = Acl({
    $id: Now.ID['mcp_endpoint'],
    name: 'x_acme_mcp.mcp',
    type: 'rest_endpoint',
    operation: 'execute',
    roles: [mcpUser],
})

RestApi({
    $id: Now.ID['mcp_api'],
    name: 'MCP',
    serviceId: 'mcp',                       // → /api/x_acme_mcp/mcp/...
    consumes: 'application/json',
    produces: 'application/json',
    enforceAcl: [mcpAcl],
    routes: [
        { $id: Now.ID['mcp_post'], name: 'rpc', method: 'POST', path: '/{target}/{profile}', script: handlePost },
        { $id: Now.ID['mcp_get'], name: 'no_stream', method: 'GET', path: '/{target}/{profile}', script: handleGet }, // 405
    ],
})
```

The handler resolves the target record from `request.pathParams.target`, checks that the profile is enabled for it, and checks role. The `dev` profile also requires `x_acme_mcp.developer` and refuses any target whose `environment` is `production`. Today nothing in the server checks that, so this would be a new safeguard. Then the handler parses `request.body.data`, dispatches, and writes the reply with `response.getStreamWriter().writeString(JSON.stringify(reply))`, so ServiceNow doesn't wrap it in `{"result": …}`. Notifications get `202` and no body.

### The target client

Tools already take an injected `SnClient` (`src/servicenow.ts`), so the port replaces this one function and leaves the tools alone:

```ts
// src/server/edge/client.ts (sketch; check names against the generated @servicenow/glide types)
import { gs } from '@servicenow/glide'
import { RESTMessageV2 } from '@servicenow/glide/sn_ws'
import type { SnClient, Target } from '../types'
import { HINTS } from '../errors'   // the HINTS table and error text moved out of src/servicenow.ts

export function makeTargetClient(target: Target, timeoutMs: number): SnClient {
    return async (path, { method = 'GET', params = {}, body } = {}) => {
        const qs = Object.entries({ sysparm_exclude_reference_link: 'true', ...params })
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
            .join('&')
        const rm = new RESTMessageV2()
        rm.setEndpoint(`${target.url}${path}?${qs}`)
        rm.setHttpMethod(method.toLowerCase())
        rm.setHttpTimeout(timeoutMs)
        rm.setRequestHeader('Accept', 'application/json')
        if (target.authMode === 'service') rm.setAuthenticationProfile(target.authType, target.profileSysId)
        else rm.setRequestorProfile('x_acme_mcp', gs.getUserID()) // per-user OAuth; verify on your release
        if (body !== undefined) {
            rm.setRequestHeader('Content-Type', 'application/json')
            rm.setRequestBody(JSON.stringify(body))
        }
        const res = rm.execute()            // synchronous
        const status = res.getStatusCode()
        const text = res.getBody()
        // same handling as src/servicenow.ts: 204/DELETE, JSON parse, HINTS by status, json.result
        ...
    }
}
```

The binary paths in `sn_dev_attach_file` work differently. Base64 content is first written as a local attachment (`GlideSysAttachment`), then sent with `setRequestBodyFromAttachment`. Copying an attachment from the story uses `saveResponseBodyAsAttachment` and then the same upload.

### Tables

```ts
// src/fluent/tables/target.now.ts
import { Table, StringColumn, UrlColumn, ChoiceColumn, BooleanColumn,
         ReferenceColumn, MultilineTextColumn } from '@servicenow/sdk/core'

export const x_acme_mcp_target = Table({
    name: 'x_acme_mcp_target',
    label: 'MCP Target',
    display: 'name',
    schema: {
        name: StringColumn({ mandatory: true, label: 'Name (URL segment)' }),
        url: UrlColumn({ mandatory: true }),
        environment: ChoiceColumn({ mandatory: true, choices: {
            development: 'Development', test: 'Test', uat: 'UAT', production: 'Production' } }),
        auth_mode: ChoiceColumn({ choices: { service: 'Service account', per_user: 'Per-user OAuth' } }),
        basic_profile: ReferenceColumn({ referenceTable: 'sys_auth_profile_basic' }),
        oauth_profile: ReferenceColumn({ referenceTable: 'oauth_entity_profile' }),
        profiles: StringColumn({ label: 'Profiles served', maxLength: 200 }),
        allowed_tables: MultilineTextColumn(),
        denied_tables: MultilineTextColumn(),
        denied_fields: MultilineTextColumn(),
        writable_tables: MultilineTextColumn(),
        write_tools: StringColumn({ maxLength: 200 }),
        read_only: BooleanColumn({ default: true }),
        active: BooleanColumn({ default: true }),
    },
})
```

`x_acme_mcp_audit` holds the fields of today's audit line: `user` (reference to `sys_user`), `target`, `profile`, `tool`, `target_table`, `record_sys_id`, `fields` (names only), `is_error`, `error_kind`, `sn_status` and `ms`. `x_acme_mcp_cache` holds `key`, `value` (JSON) and `expires`. Only admins get ACLs to read or write these tables. The audit table gets read for an auditor role if you want one.

## Where today's pieces go

| Today | Control instance | Effort |
|---|---|---|
| `SN_INSTANCE` | `x_acme_mcp_target.url`. The `{target}` path segment picks the record. | – |
| `SN_AUTH_MODE`, `SN_USER`/`SN_PASSWORD`/`SN_TOKEN` | `auth_mode`, `basic_profile` / `oauth_profile` | – |
| `SN_ALLOWED_TABLES`, `SN_DENIED_TABLES`, `SN_DENIED_FIELDS`, `SN_WRITABLE_TABLES` | Fields on the target record, same syntax | – |
| `SN_READ_ONLY`, `SN_WRITE_TOOLS`, `MCP_PROFILES` | `read_only`, `write_tools`, `profiles` on the target record | – |
| `MCP_RATE_LIMIT` | A REST API rate limit rule on the MCP API (per hour, per user) | – |
| `MCP_TOKEN`, `PORT` | Not needed | – |
| `src/app.ts` | `edge/handler.ts` + `mcp/dispatch.ts` | Rewrite (small) |
| `src/tools/index.ts`, `src/tools/shared.ts` | `mcp/registry.ts` | Rewrite the registrar; keep the wrapper logic |
| `src/servicenow.ts` | `edge/client.ts` | Rewrite on `RESTMessageV2`; keep `HINTS` and error text |
| `src/config.ts` | `edge/target-config.ts` | Rewrite: read a record instead of env |
| `src/cache.ts` | `edge/cache.ts` | Rewrite: no `#private`, no cross-call memory |
| `src/audit.ts` | `edge/audit.ts` | Rewrite: insert a row |
| `src/rate-limit.ts` | – | Dropped |
| `src/policy.ts`, `src/patterns.ts`, `src/profiles.ts`, `src/metadata.ts`, `src/helpers.ts` | `src/server/` | Small changes: error classes, cache, Zod |
| `src/tools/*` (except QBR deck) | `src/server/tools/*` | Mostly as-is if spike items 1 and 2 pass |
| `src/qbr.ts` | `src/server/qbr.ts` | As-is |
| `src/qbr-deck.ts` | – | Rebuild on `pizzip`, or drop the deck |
| `test/` | `test/` (bun) + `src/fluent/tests/` (ATF) | Tool tests carry over if they inject an `SnClient`; HTTP tests become ATF |

## Setup on the control instance

1. **Pick the control instance.** Use a dedicated instance that nothing is cloned onto. If it has to be a sub-prod instance that receives clones, add the app's tables and the credential and OAuth records to the clone's exclude and preserve lists. Otherwise a clone either wipes them or overwrites them with production's copy. Don't use production: cloning production down would copy the app and its stored target credentials onto a sub-prod instance.
2. **On each target instance:**
   - Create the agent account with the roles in [developer-toolset.md](developer-toolset.md#servicenow-roles).
   - For per-user OAuth, also register an OAuth API endpoint for the control instance, with redirect URL `https://<control>.service-now.com/oauth_redirect.do`.
3. **Build and install the app** on the control instance from the repo: `now-sdk build`, then `now-sdk install`. Run `now-sdk <subcommand> --help` first for the flags.
4. **Create the credentials** on the control instance:
   - Service account: a Basic auth profile, or an OAuth profile against the target's `oauth_token.do`.
   - Per-user: an OAuth provider entry for the target. Each developer then authorizes it once.
5. **Create one target record per instance.** Start with `read_only=true` and an explicit `allowed_tables` list. Turn on `development` in `write_tools` only for sub-prod targets.
6. **Give users roles:** `x_acme_mcp.user` for the general profiles, `x_acme_mcp.developer` for `dev`, and `x_acme_mcp.admin` for whoever manages targets. Keep the admin list short.
7. **Set up inbound OAuth for MCP clients** on the control instance (an OAuth API endpoint for external clients). Users get a token and connect:
   `claude mcp add --transport http sn-acmedev https://<control>.service-now.com/api/x_acme_mcp/mcp/acmedev/dev --header "Authorization: Bearer <token>"`
8. **Add a REST API rate limit rule** for the MCP API, and a Table Cleaner entry for `x_acme_mcp_audit` (and `x_acme_mcp_cache`).
9. **Smoke test:** `initialize`, `tools/list`, one read, one refused write, then the ATF suite.

## Spike first

Each of these could change the plan. Check them on a PDI before porting anything:

1. **`async`/`await` in a Scripted REST transaction.** Does a module handler that awaits promise-returning (but synchronous) client calls finish before the response is sent? If not, the `SnClient` contract becomes synchronous, and that touches every tool.
2. **Zod 4 on the instance.** Does it bundle and run, given that `new Function` is disallowed? If not, use build-time JSON Schema plus hand validation.
3. **Raw JSON-RPC replies.** Does `getStreamWriter()` produce an unwrapped body? Does content negotiation accept `Accept: application/json, text/event-stream`?
4. **Per-user outbound OAuth.** Check `setRequestorProfile` and token refresh on your release.
5. **Worst-case timing.** Time `sn_dev_save_artifact`, and `sn_dev_attach_run_log` with 500 captured updates, against the inbound REST time limit.
6. **Retries.** Is there a supported way to wait in a scoped script, or do 429/503 retries go away?
7. **Licensing** of instance-to-instance REST calls (ask the account team).
