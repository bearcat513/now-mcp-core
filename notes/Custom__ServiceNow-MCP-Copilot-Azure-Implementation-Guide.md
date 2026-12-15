# ServiceNow MCP Server for Microsoft 365 Copilot
### End-to-end implementation guide: Bun + Hono MCP server, Azure hosting, per-user OAuth, Copilot Studio

> **Scope:** A small, self-built ServiceNow MCP server (Bun + Hono + official MCP TypeScript SDK) running on Azure Container Apps. It uses per-user OAuth against ServiceNow. Copilot Studio agents, one per process area, use it and are published to Microsoft 365 Copilot and Teams.
> **Why this pattern:** You don't need a Now Assist entitlement or assist consumption. It works on any ServiceNow release from Tokyo onward. Every action runs as the real user under ServiceNow ACLs. The server is a small TypeScript codebase you own and can review.
> **Server version:** this guide matches **v0.2.0** (2026-12-10): 17 tools, process-area profiles (`itsm`, `esc`, `csm`, `cmdb`), 140 passing tests. The server code is done (Phase 0 is "get it running", not "write it"). For a self-hosted alternative to Azure, see [`coolify_deployment.md`](coolify_deployment.md). Open work is tracked in [`RECOMMENDATIONS.md`](RECOMMENDATIONS.md).
> **Status markers:** ⚠️ = check this in your environment before you rely on it. These are things the docs don't fully cover, or that vary by tenant or version.

---

## Contents
1. [Architecture](#1-architecture)
2. [Prerequisites](#2-prerequisites)
3. [Phase 0 – Get the MCP server running](#3-phase-0--get-the-mcp-server-running)
4. [Phase 1 – ServiceNow configuration](#4-phase-1--servicenow-configuration)
5. [Phase 2 – Azure foundation](#5-phase-2--azure-foundation)
6. [Phase 3 – Deploy the MCP server](#6-phase-3--deploy-the-mcp-server)
7. [Phase 4 – Validate the server](#7-phase-4--validate-the-server)
8. [Phase 5 – Copilot Studio agents](#8-phase-5--copilot-studio-agents)
9. [Phase 6 – Publish to Microsoft 365 Copilot and Teams](#9-phase-6--publish-to-microsoft-365-copilot-and-teams)
10. [Phase 7 – Security hardening](#10-phase-7--security-hardening)
11. [Phase 8 – Operations](#11-phase-8--operations)
12. [Troubleshooting](#12-troubleshooting)
13. [Rollout plan and checklists](#13-rollout-plan-and-checklists)
14. [Appendix A – Tools reference](#14-appendix-a--tools-reference)
15. [Appendix B – Encoded query cheat sheet](#15-appendix-b--encoded-query-cheat-sheet)
16. [Appendix C – Configuration reference](#16-appendix-c--configuration-reference)
17. [Appendix D – Extending the server](#17-appendix-d--extending-the-server)

---

## 1. Architecture

```
 ┌──────────────────────────┐
 │ User in M365 Copilot /   │
 │ Teams                    │
 └────────────┬─────────────┘
              │
 ┌────────────▼─────────────┐   OAuth 2.0 auth code (first use, per user)
 │ Copilot Studio agents    │──────────────────────────────┐
 │ one per process area     │   stores + refreshes the     │
 │ (MCP tool, Manual OAuth) │   user's ServiceNow token    │
 └────────────┬─────────────┘                              │
              │ HTTPS  Streamable HTTP  POST /mcp/<profile> │
              │ Authorization: Bearer <user's SN token>     │
 ┌────────────▼─────────────┐                              │
 │ (optional) Azure Front   │                              │
 │ Door / APIM – WAF, rate  │                              │
 │ limiting                 │                              │
 └────────────┬─────────────┘                              │
 ┌────────────▼─────────────┐                              │
 │ Azure Container Apps     │                              │
 │ Bun + Hono MCP server    │                              │
 │ stateless, port 8080     │                              │
 │ /mcp  /mcp/itsm  /mcp/esc│                              │
 │ /mcp/csm  /mcp/cmdb      │                              │
 │ /health                  │                              │
 └────────────┬─────────────┘                              │
              │ REST (Table, Stats, Knowledge APIs),       │
              │ forwarding the caller's bearer token       │
              │ static egress IP via NAT Gateway           │
 ┌────────────▼─────────────┐                              │
 │ ServiceNow instance      │◀─────────────────────────────┘
 │ OAuth app + ACLs         │  /oauth_auth.do  /oauth_token.do
 └──────────────────────────┘
```

**Key difference from proxy-style MCP servers:** this server does **not** run an OAuth proxy. Copilot Studio does the OAuth flow **directly against ServiceNow** (Manual OAuth). Then it sends the user's ServiceNow access token to the MCP server as a bearer token, and the server forwards it on every ServiceNow call. As a result:

- The server stores no tokens, sessions or client secrets. Restarts don't log users out, and scaling out is trivial. The only state is a short-lived, in-memory cache of table metadata, kept separately per caller (keyed by a hash of the token).
- The ServiceNow OAuth client secret lives in the Copilot Studio connection, not in Azure.
- ServiceNow checks the token on every call, so an invalid or expired token fails at ServiceNow with a 401.

**OAuth flow (per user):**
1. On first use, Copilot Studio shows the user a sign-in card.
2. Copilot Studio sends the user to the ServiceNow `/oauth_auth.do` login page, where SSO and MFA apply.
3. ServiceNow redirects to the **Copilot Studio callback URL** with an authorization code.
4. Copilot Studio exchanges the code at `/oauth_token.do`, stores the tokens and refreshes them.
5. Each MCP request carries `Authorization: Bearer <token>`. The server forwards it, so ACLs, roles and the ServiceNow audit trail show the real person.

**Process-area profiles.** One process serves several MCP endpoints. Each has its own small tool set (at most 20, enforced by a test), its own table allowlist and its own server instructions:

| Endpoint | Profile | For | Tools (read-only → all write groups on) |
|---|---|---|---|
| `/mcp/itsm` | IT service management | Incidents, problems, changes | 8 → 12 |
| `/mcp/esc` | Employee self-service | My requests, approvals, knowledge | 9 → 12 |
| `/mcp/csm` | Customer service | Cases, accounts, SLAs, QBR decks | 9 → 13 |
| `/mcp/cmdb` | CMDB (always read-only) | CIs, classes, relationships | 9 |
| `/mcp` | `default` | Everything the env config allows (power users, testing) | up to 17 |

In Copilot Studio you build **one agent per process area** and point it at that area's endpoint. A small, focused tool list makes the orchestrator pick tools more reliably than one agent with every tool. A profile can only **narrow** the env config (section 6.3), never widen it.

**Request pipeline** (`src/app.ts`), in order:
1. **Profile routing**: `/mcp` or `/mcp/<name>`. An unknown or unserved profile gets `404` before any auth or body parsing.
2. **Body limit**: 1 MiB.
3. **Audit**: one JSON line per `tools/call`, written after the response.
4. **Auth**: in user mode, a missing bearer token gets `401` with `WWW-Authenticate: Bearer`. In service mode, the optional `MCP_TOKEN` is checked.
5. **Rate limit**: per caller token, per replica (`MCP_RATE_LIMIT`, default 120 tool calls per minute). Over the limit, the caller gets a JSON-RPC error with HTTP `429` and `Retry-After`.
6. **MCP**: a new `McpServer` and stateless `StreamableHTTPTransport` per request, with JSON responses (`enableJsonResponse: true`, so no SSE stream).

**How the model uses the tools** (also sent to the client as server `instructions`, tailored per profile):
1. Record numbers (`INC0010023`, `CHG…`, `RITM…`, `KB…`, `CS…`): `sn_get_record` with just the number; `sn_get_journal` for its comments and work notes
2. "How do I…" questions: `sn_search_knowledge`
3. Pending approvals: `sn_my_approvals`. QBR deck for a customer account: `sn_customer_qbr`
4. Otherwise: `sn_find_tables` → `sn_describe_table` → `sn_get_choices` → `sn_query` / `sn_aggregate`
5. Writes (only when enabled): `sn_add_comment` / `sn_add_work_note`, `sn_approve` / `sn_reject`, `sn_create_record` / `sn_update_record`, always after the user confirms

---

## 2. Prerequisites

### Licensing and access
| Area | Requirement |
|---|---|
| ServiceNow | Any release from Tokyo onward (PKCE needs San Diego or later). Admin access to the OAuth Application Registry. Users have roles for what they'll do, for example `itil`. Users can read the metadata tables the server uses (section 4.3). |
| ServiceNow licensing | ⚠️ Ask your ServiceNow account team how your contract treats API access and AI-driven access for each user role. Get the answer in writing. |
| ServiceNow plugins | Optional: Knowledge Management REST API (`sn_km_api`) for ranked knowledge search; without it the server falls back to a text search on `kb_knowledge`. Customer Service Management for the `csm` profile. |
| Microsoft | Copilot Studio license or capacity. M365 Copilot licenses for end users, or Copilot Studio pay-as-you-go message billing. Teams admin rights to approve the apps. |
| Azure | Subscription with Contributor on a resource group. Rights to create ACR, Container Apps, VNet, NAT Gateway and (optionally) Key Vault. |
| Power Platform | Environment for the agents. DLP policy that allows the MCP connector. |
| DNS / TLS | A hostname you control, for example `snow-mcp.contoso.com` (optional but recommended). |

### Tooling
- [Bun](https://bun.sh) 1.4.5 (the version the Docker image pins)
- Azure CLI 2.60+ with the `containerapp` extension: `az extension add -n containerapp`
- Git and Docker (local testing only; ACR builds images in the cloud)
- `curl` and `jq` for testing
- MCP Inspector (`bun run inspector`) for testing

### Decisions to make up front
| Decision | Recommendation |
|---|---|
| Which process areas get an agent | Start with one or two, for example `itsm` for the service desk and `esc` for employees. Serve only those (`MCP_PROFILES=itsm,esc`). |
| Serve the broad `/mcp` endpoint? | Not in production. Leave `default` out of `MCP_PROFILES`; use it only on a dev/test deployment. |
| Read-only vs read/write at launch | Start read-only (`SN_READ_ONLY=true`, the default). Then enable narrow write groups (`comments`, `approvals`) before the generic `create`/`update` tools. |
| Table surface | Set `SN_ALLOWED_TABLES` to the union of the tables your served profiles need (section 6.3), plus `SN_DENIED_TABLES` / `SN_DENIED_FIELDS` for sensitive tables and fields. |
| One Container App or one per profile | One app serving several profiles is simplest. Use one app per profile (`MCP_PROFILES=<name>`) when an area needs its own scaling, network rules or env. |
| Gateway in front (APIM/Front Door) | Optional for the pilot, recommended for production |

---

## 3. Phase 0 – Get the MCP server running

### 3.1 Get the code
```bash
git clone <your repo> servicenow-mcp && cd servicenow-mcp
bun install
bun test        # 140 tests against a mocked ServiceNow
bun check       # type check
```

**Stack:** Bun runtime, Hono 5, the official MCP TypeScript SDK (v1), `@hono/mcp` for the Streamable HTTP transport, Zod 4 for input schemas, and `pptxgenjs` for the QBR deck.

### 3.2 How the code is organized
| Path | What |
|---|---|
| `index.ts` | Entry point: loads config, prints warnings and a JSON `startup` line, serves the app (`idleTimeout: 120` so slow ServiceNow calls aren't cut off) |
| `src/config.ts` | Env parsing and startup checks |
| `src/profiles.ts` | Process-area profiles: tools, tables, write groups and instructions per endpoint |
| `src/app.ts` | Hono app: `/health`, profile routing, body limit, audit, auth, rate limit, stateless `/mcp` and `/mcp/<profile>` |
| `src/servicenow.ts` | REST client: auth header, User-Agent `servicenow-mcp/<version>`, 30 s timeout, one retry of GETs on 429/503 (honours `Retry-After` up to 5 s), never follows redirects, `ServiceNowError` with a hint for the model |
| `src/policy.ts` | Table and field access rules, dot-walk checks, encoded-query parsing, `javascript:` allowlist |
| `src/metadata.ts` | Cached table hierarchy, dictionary, user language and number prefixes |
| `src/patterns.ts`, `src/cache.ts`, `src/rate-limit.ts`, `src/audit.ts`, `src/helpers.ts` | Table/field patterns, TTL+LRU cache, token bucket, user resolver for audit lines, Zod identifier schemas and error classification |
| `src/qbr.ts`, `src/qbr-deck.ts` | QBR period math and talking points; the .pptx builder |
| `src/tools/` | `index.ts` has `createServer()` and decides which tools register; one file per tool or tool family; `shared.ts` has the tool wrapper |

Every tool follows the same pattern. The wrapper in `src/tools/shared.ts` turns a returned value into JSON text and a thrown error into `isError: true` with a message the model can act on, and records audit details:

```ts
export const registerExample: RegisterTool = ({ tool, sn, policy }) => {
  tool(
    "sn_example",
    {
      title: "Human title",
      description: "What the model should use it for",
      inputSchema: { table: tableName /* ...zod fields */ },
      annotations: READ, // { readOnlyHint: true, openWorldHint: true }
    },
    async ({ table }) => {
      policy.assertRead(table);
      return sn(`/api/now/table/${table}`, { params: { /* sysparm_* */ } });
    },
  );
};
```

Per-user mode, `sn_whoami`, audit logging and every other change the earlier drafts of this guide listed are already in the code. You don't need to change the code to deploy it.

### 3.3 Local development (service mode)
Use basic auth against a sub-prod instance or a Personal Developer Instance to try the tools before you add OAuth. Copy `.env.example` to `.env` (Bun loads it automatically; it's git-ignored):

```bash
SN_INSTANCE=dev12345
SN_AUTH_MODE=service
SN_USER=mcp.integration
SN_PASSWORD=change-me
SN_ALLOWED_TABLES=incident,change_request,problem,cmdb_ci_*,sys_user,kb_knowledge,sc_req_item,sysapproval_approver
# SN_DENIED_FIELDS=sys_user.mobile_phone,sys_user.home_phone
# SN_READ_ONLY=false
# MCP_PROFILES=default,itsm
# PORT=3000
```

The integration user needs read ACLs on the target tables, read access to the metadata tables in section 4.3, and the `snc_basic_auth_api_access` role if your instance restricts REST basic auth (it does by default on newer PDIs).

```bash
bun run dev      # bun --hot index.ts, reloads on save
curl -s localhost:3000/health | jq
# {"ok":true,"version":"0.2.0","instance":"https://dev12345.service-now.com","authMode":"service",
#  "readOnly":true,"profiles":{"default":10,"itsm":8,"esc":9,"csm":8,"cmdb":9}}

bun run inspector
```
In the Inspector, choose **Streamable HTTP**, enter `http://localhost:3000/mcp` (or `/mcp/itsm`), select **Connect**, then run `sn_get_record` with `number: "INC0010001"` or `sn_find_tables` with `search: "incident"`.

At startup the server prints one JSON `startup` line (version, auth mode, allowlists, the tools each served profile registers) and a warning for risky or contradictory settings, for example no allowlist, or generic writes on with no writable tables.

Optional local client test with Claude Code:
```bash
claude mcp add --transport http servicenow http://localhost:3000/mcp/itsm
```

### 3.4 Local test of user mode
Get a user token from the ServiceNow OAuth app (Phase 1). For a quick test, use the password grant on a sub-prod instance, if your OAuth app allows it:
```bash
SN_TOKEN=$(curl -s https://dev12345.service-now.com/oauth_token.do \
  -d grant_type=password -d client_id=$CID -d client_secret=$CSECRET \
  -d username=abel.tuter -d password='***' | jq -r .access_token)

SN_AUTH_MODE=user SN_USER= SN_PASSWORD= bun index.ts
# In Inspector: Authentication → Bearer token = $SN_TOKEN, then run sn_whoami
```
`MCP_TOKEN` must be unset in user mode: the server refuses to start with both, because both use the `Authorization` header.

### 3.5 Dockerfile
The repo's `Dockerfile`:
```dockerfile
FROM oven/bun:1.4.5
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY index.ts ./
COPY src ./src
ENV PORT=8080 NODE_ENV=production
EXPOSE 8080
USER bun
CMD ["bun", "index.ts"]
```
Only `index.ts`, `src/` and the production dependencies go into the image; `notes/` and `test/` don't. Tag releases (for example `v0.2.0`, matching `package.json`) and deploy only tagged builds. The version shows up in `/health`, the startup line and the User-Agent ServiceNow sees.

---

## 4. Phase 1 – ServiceNow configuration

### 4.1 Create the OAuth application
1. Go to **System OAuth > Application Registry > New > Create an OAuth API endpoint for external clients**.
2. Configure:

| Field | Value |
|---|---|
| Name | `MCP Server – Copilot` |
| Client ID | auto-generated (copy it) |
| Client Secret | auto-generated (copy it; it goes into the Copilot Studio connection) |
| Redirect URL | **The Copilot Studio callback URL(s)** (from Phase 5, step 8.3) |
| Refresh Token Lifespan | for example `604800` (7 days) to balance convenience and security |
| Access Token Lifespan | for example `1800` (30 min) |
| PKCE Required | ✅ only if Copilot Studio sends PKCE ⚠️ (test it; turn it off if the token exchange fails) |
| Active | ✅ |

> The redirect URL points to **Copilot Studio**, not to the MCP server, because Copilot Studio runs the OAuth flow and the MCP server only receives the resulting token. You get the callback URL when you create the MCP tool in Copilot Studio. Create the OAuth app now with a placeholder, then come back and set it. All profile agents can share this one OAuth app. ⚠️ If each agent's MCP tool shows a different callback URL, enter them all in the Redirect URL field, separated by commas.

### 4.2 Scope restriction / REST API Access Policies (Zurich and later)
With the default "Securely scoped" OAuth setting, Table API calls fail with `invalid_token`. Pick one option:

- **Option A (recommended):** Keep secure scoping and create **REST API Access Policies** (System Web Services > REST API Access Policies) for this OAuth app. Allow:
  - **Table API** (`/api/now/table`): the tables your profiles use, plus the metadata tables in 4.3
  - **Aggregate API** (`/api/now/stats`): used by `sn_aggregate` and the QBR deck
  - **Knowledge Management API** (`/api/sn_km_api`): optional; `sn_search_knowledge` falls back to the Table API on `kb_knowledge` when it's refused or missing
- **Option B (pilot only):** Set the OAuth app's **Scope Restriction** to *Broadly scoped*.

### 4.3 Users and roles
- Users sign in as themselves, so their existing roles and ACLs apply.
- Make sure target users have the roles they need for their process area, for example `itil` for `itsm`, approver rights for `esc` approvals, and CSM agent roles for `csm`.
- The server reads these tables for its own lookups. Users need read access to them, and your REST API Access Policies must include them:

| Table | Used for | If the user can't read it |
|---|---|---|
| `sys_db_object` | Table hierarchy (`incident → task`), `sn_find_tables` | Schema tools fail; record tools can't resolve inherited fields |
| `sys_dictionary` | `sn_describe_table`, dot-walk checks, write field checks | Dot-walked fields are refused (fail closed); writes are refused |
| `sys_choice` | `sn_get_choices` | Empty choice lists |
| `sys_user` | `sn_whoami`, user language, the audit log's `user_name` | `sn_whoami` fails; audit shows `unresolved` |
| `sys_user_grmember` | Groups in `sn_whoami` | `groups: null` with a note |
| `sys_number` | Finding the table for a record number | Falls back to a built-in prefix list (INC, CHG, CTASK, PRB, PTASK, REQ, RITM, SCTASK, TASK, KB) |
| `sys_journal_field` | `sn_get_journal` | Falls back to the record's journal fields as formatted text |

  ⚠️ Many non-admin roles can't read `sys_dictionary` by default. Add a read ACL or a dedicated role if `sn_describe_table` comes back empty.
- You can give read-only pilot users `snc_read_only` as an extra guardrail.
- ⚠️ Ask your account team which license type each role consumes (fulfiller, requester, etc.).

### 4.4 Make invalid queries return nothing
By default ServiceNow **ignores** encoded-query conditions on unknown fields, so a typo such as `actve=true` returns every record. Set the system property `glide.invalid_query.returns_no_rows` to `true` so such a query returns no rows. ⚠️ This is instance-wide; test it in sub-prod first, because other integrations that rely on the lenient behaviour will change too. The server's instructions already tell the model to check field names with `sn_describe_table`.

### 4.5 Inbound protections
- **Inbound REST rate limits:** System Web Services > REST API Rate Limiting. Create a rule for this OAuth app or the user population, for example 1,000 requests per hour per user. The server retries a GET once on 429 and then passes the error to the model with a "wait and try again" hint. One tool call can make several REST calls (metadata lookups, number lookups), so size the limit with headroom.
- **IP Address Access Control** (optional, recommended for prod): allow the Azure NAT Gateway egress IP from Phase 2 for API traffic. Test carefully so you don't lock out UI users. The OAuth login itself comes from the user's browser, not from Azure.

### 4.6 Phase 1 outputs
| Item | Where it goes |
|---|---|
| OAuth Client ID | Copilot Studio MCP tool (Manual OAuth), each agent |
| OAuth Client Secret | Copilot Studio MCP tool (Manual OAuth), each agent |
| Instance URL | Container App env var `SN_INSTANCE`; Copilot Studio authorization and token URLs |

---

## 5. Phase 2 – Azure foundation

Set variables (adjust them to your naming standards):

```bash
# ---- variables ----
export LOC=eastus
export RG=rg-snow-mcp-prod
export ACR=acrsnowmcp$RANDOM          # must be globally unique, lowercase
export LAW=law-snow-mcp
export VNET=vnet-snow-mcp
export SUBNET=snet-aca
export NATGW=nat-snow-mcp
export PIP=pip-snow-mcp-egress
export ACA_ENV=cae-snow-mcp
export APP=ca-snow-mcp
export UAMI=id-snow-mcp
export SN_INSTANCE=https://yourinstance.service-now.com

az group create -n $RG -l $LOC
```

### 5.1 Log Analytics
```bash
az monitor log-analytics workspace create -g $RG -n $LAW -l $LOC
LAW_ID=$(az monitor log-analytics workspace show -g $RG -n $LAW --query customerId -o tsv)
LAW_KEY=$(az monitor log-analytics workspace get-shared-keys -g $RG -n $LAW --query primarySharedKey -o tsv)
```

### 5.2 Networking with a static egress IP
A static outbound IP lets you allowlist the server in ServiceNow IP Access Control.

```bash
az network vnet create -g $RG -n $VNET --address-prefix 10.50.0.0/16

az network public-ip create -g $RG -n $PIP --sku Standard --allocation-method Static
az network nat gateway create -g $RG -n $NATGW --public-ip-addresses $PIP

# Container Apps (workload profiles) needs a subnet delegated to Microsoft.App/environments, /27 or larger
az network vnet subnet create -g $RG --vnet-name $VNET -n $SUBNET \
  --address-prefixes 10.50.0.0/23 \
  --delegations Microsoft.App/environments \
  --nat-gateway $NATGW

EGRESS_IP=$(az network public-ip show -g $RG -n $PIP --query ipAddress -o tsv)
echo "Allowlist this IP in ServiceNow: $EGRESS_IP"
```

### 5.3 Container registry and identity
```bash
az acr create -g $RG -n $ACR --sku Basic

az identity create -g $RG -n $UAMI
UAMI_ID=$(az identity show -g $RG -n $UAMI --query id -o tsv)
UAMI_PRINCIPAL=$(az identity show -g $RG -n $UAMI --query principalId -o tsv)

# Allow the identity to pull images
az role assignment create --assignee $UAMI_PRINCIPAL --role AcrPull \
  --scope $(az acr show -n $ACR --query id -o tsv)
```

### 5.4 Key Vault (optional)
In per-user mode the server holds **no secrets**, because the ServiceNow client secret lives in Copilot Studio. You only need Key Vault if you also run a service-mode instance (for example a dev/test endpoint with `SN_PASSWORD` or `MCP_TOKEN`):

```bash
export KV=kv-snow-mcp-$RANDOM
az keyvault create -g $RG -n $KV -l $LOC --enable-rbac-authorization true
az role assignment create --assignee $UAMI_PRINCIPAL --role "Key Vault Secrets User" \
  --scope $(az keyvault show -n $KV --query id -o tsv)
az role assignment create --assignee $(az ad signed-in-user show --query id -o tsv) \
  --role "Key Vault Secrets Officer" --scope $(az keyvault show -n $KV --query id -o tsv)

az keyvault secret set --vault-name $KV -n mcp-token --value "$(openssl rand -hex 32)"
KV_SECRET_URI=$(az keyvault secret show --vault-name $KV -n mcp-token --query id -o tsv)
# Reference with: --secrets mcp-token=keyvaultref:$KV_SECRET_URI,identityref:$UAMI_ID
#                 --env-vars MCP_TOKEN=secretref:mcp-token
```

### 5.5 Container Apps environment (VNet-integrated)
```bash
SUBNET_ID=$(az network vnet subnet show -g $RG --vnet-name $VNET -n $SUBNET --query id -o tsv)

az containerapp env create -g $RG -n $ACA_ENV -l $LOC \
  --infrastructure-subnet-resource-id $SUBNET_ID \
  --enable-workload-profiles \
  --logs-workspace-id $LAW_ID --logs-workspace-key $LAW_KEY
```

---

## 6. Phase 3 – Deploy the MCP server

### 6.1 Pin the source
```bash
cd servicenow-mcp
git checkout v0.2.0     # deploy tagged, reviewed builds only
```

The repo has no release tags yet. Create the first one from the reviewed `main` commit before you deploy: `git tag v0.2.0 && git push --tags`.

### 6.2 Build the image in ACR
```bash
az acr build -r $ACR -t snow-mcp:0.2.0 .
```

### 6.3 Choose the table surface
Each profile has its own table list in `src/profiles.ts`, but it's **intersected** with `SN_ALLOWED_TABLES`. A table that isn't in the env allowlist isn't available to any profile. Set the env allowlist to the union of the tables your served profiles need. For all four profiles:

```bash
export SN_TABLES='task,incident,incident_task,problem,problem_task,change_request,change_task,task_ci,cmdb,cmdb_ci*,cmdb_rel_ci,cmdb_rel_type,sc_request,sc_req_item,sc_task,sysapproval_approver,kb_knowledge,sn_customerservice_*,customer_account,customer_contact,csm_consumer,task_sla,contract_sla,ast_contract,sys_user,sys_user_group,cmn_location,core_company,cmn_department'
```
Drop the tables of profiles you don't serve. Entries ending in `*` are prefix patterns.

Then block what should never be reachable, even where a pattern would match:

```bash
export SN_DENIED_TABLES='cmdb_ci_appl_secret'
export SN_DENIED_FIELDS='sys_user.mobile_phone,sys_user.home_phone,*.u_ssn'
```
Denied fields are never returned, queried, grouped, sorted or written. A rule on a parent table covers its children (`task.work_notes` covers `incident`). When any restriction is set, every dot-walk hop (`caller_id.email`) is checked too.

### 6.4 Create the Container App
```bash
az containerapp create -g $RG -n $APP \
  --environment $ACA_ENV \
  --image $ACR.azurecr.io/snow-mcp:0.2.0 \
  --registry-server $ACR.azurecr.io --registry-identity $UAMI_ID \
  --user-assigned $UAMI_ID \
  --target-port 8080 --ingress external --transport http \
  --min-replicas 1 --max-replicas 3 \
  --cpu 0.5 --memory 1.0Gi \
  --env-vars \
     PORT=8080 \
     SN_INSTANCE=$SN_INSTANCE \
     SN_AUTH_MODE=user \
     SN_READ_ONLY=true \
     "SN_ALLOWED_TABLES=$SN_TABLES" \
     "SN_DENIED_TABLES=$SN_DENIED_TABLES" \
     "SN_DENIED_FIELDS=$SN_DENIED_FIELDS" \
     MCP_PROFILES=itsm,esc,csm,cmdb \
     MCP_RATE_LIMIT=120

FQDN=$(az containerapp show -g $RG -n $APP --query properties.configuration.ingress.fqdn -o tsv)
echo "https://$FQDN"
```

Unlike proxy-based servers, this one needs no `MCP_BASE_URL` or callback route. The hostname matters only for the Copilot Studio Server URLs.

`MCP_PROFILES` leaves out `default`, so `/mcp` returns 404 and only the process-area endpoints are served. To run an area in its own app (its own scaling, network rules or env), deploy the same image again as another Container App with `MCP_PROFILES=<name>`.

### 6.5 Read-only first, then writes
Read-only is the default (`SN_READ_ONLY=true`): write tools aren't registered at all. Writes need three settings, and a profile can only narrow them:

| Setting | What it does |
|---|---|
| `SN_READ_ONLY=false` | Master switch |
| `SN_WRITE_TOOLS` | Write groups: `comments` (`sn_add_comment`, `sn_add_work_note`), `approvals` (`sn_approve`, `sn_reject`), `generic` (`sn_create_record`, `sn_update_record`). Default `generic` when writes are on. |
| `SN_WRITABLE_TABLES` | Tables the `generic` tools may write. Empty means the generic tools aren't registered. |

Profiles add their own limits: `itsm` allows `generic` and `comments` on incident, problem, change and their tasks; `esc` allows `comments` and `approvals`; `csm` allows `generic` (on `sn_customerservice_case` only) and `comments`; `cmdb` never writes.

A sensible second step after the read-only pilot is the narrow groups only:
```bash
az containerapp update -g $RG -n $APP --set-env-vars SN_READ_ONLY=false SN_WRITE_TOOLS=comments,approvals
```
And later, generic writes for ITSM:
```bash
az containerapp update -g $RG -n $APP --set-env-vars \
  SN_WRITE_TOOLS=comments,approvals,generic \
  SN_WRITABLE_TABLES=incident,incident_task,change_task
```
Startup warns when a served profile's writable tables don't overlap `SN_WRITABLE_TABLES`. Check the `startup` line in the logs to see exactly which tools each profile registered.

### 6.6 Health probes
The server exposes `GET /health`. Configure HTTP liveness and readiness probes on `/health` port 8080 in the portal (Container App > Containers > Health probes) or with YAML (`az containerapp update --yaml`). `/health` doesn't call ServiceNow, so it shows that the process is up, not that ServiceNow can be reached.

### 6.7 Custom domain and managed certificate (recommended)
```bash
# 1. Create DNS records at your DNS provider:
#    CNAME snow-mcp.contoso.com -> $FQDN
#    TXT   asuid.snow-mcp.contoso.com -> (value from the command below)
az containerapp show -g $RG -n $APP --query properties.customDomainVerificationId -o tsv

# 2. Bind with a free managed certificate
az containerapp hostname add  -g $RG -n $APP --hostname snow-mcp.contoso.com
az containerapp hostname bind -g $RG -n $APP --hostname snow-mcp.contoso.com \
  --environment $ACA_ENV --validation-method CNAME
```

### 6.8 Optional: Azure API Management / Front Door in front
Add these when you need a WAF, central rate limiting or IP filtering:
- **Front Door Premium + WAF:** simplest for public exposure. Lock the Container App ingress to Front Door with the `X-Azure-FDID` header check or Private Link.
- **APIM:** rate limits per subscription or caller, and request logging.
- **Responses:** the server answers with plain JSON (no SSE stream), so response buffering isn't a problem. Allow request bodies up to 1 MiB (the server's own limit) and set the backend timeout above 30 s, the server's ServiceNow timeout. The QBR tool can take longer than other tools, because it makes several ServiceNow calls and builds a deck.
- The gateway must pass the `Authorization` header through **unchanged**, because it holds the user's ServiceNow token. Don't put APIM's own auth on that header. If you need gateway auth, use a subscription key header instead.
- The server's per-caller rate limit is per replica. For a hard limit across replicas, enforce it at the gateway too.
- If you add a gateway, the Copilot Studio Server URLs must use the **gateway** hostname.

---

## 7. Phase 4 – Validate the server

### 7.1 Check startup
```bash
az containerapp logs show -g $RG -n $APP --follow
```
The server exits at startup with `servicenow-mcp: <reason>` if `SN_INSTANCE` is missing or isn't `https`, if `SN_AUTH_MODE=service` has no credentials, if `MCP_TOKEN` is set in user mode, or if a setting has an invalid value (for example an unknown profile in `MCP_PROFILES` or a group in `SN_WRITE_TOOLS`). Check these first if the revision is unhealthy.

On a good start you'll see any warnings, then one `{"event":"startup",...}` line listing the allowlists and the tools each profile registered.

### 7.2 Health check
```bash
BASE=https://snow-mcp.contoso.com
curl -s $BASE/health | jq
# {"ok":true,"version":"0.2.0","instance":"https://yourinstance.service-now.com","authMode":"user",
#  "readOnly":true,"profiles":{"itsm":8,"esc":9,"csm":9,"cmdb":9}}
```
A profile with a lower count than you expect usually means `SN_ALLOWED_TABLES` is missing a table it needs (for example `csm` without `sn_customerservice_case` and `customer_account` has no `sn_customer_qbr`).

### 7.3 Check that unauthenticated calls and unserved profiles are rejected
```bash
curl -i -X POST $BASE/mcp/itsm \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
# Expect: 401 with WWW-Authenticate: Bearer

curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/mcp/nope
# Expect: 404 (also for /mcp when default isn't in MCP_PROFILES)
```

### 7.4 Check that a bad token is rejected by ServiceNow
```bash
curl -s -X POST $BASE/mcp/itsm \
  -H "Authorization: Bearer not-a-real-token" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"sn_whoami","arguments":{}}}' | jq
# Expect: a tool result with isError: true and "ServiceNow 401: ... Ask the user to sign in to ServiceNow again."
```

### 7.5 End-to-end test with a real user token (before Copilot)
1. Get a user token (see 3.4) against the target instance.
2. In MCP Inspector, connect to `https://snow-mcp.contoso.com/mcp/itsm` with that bearer token. **List Tools** should show the profile's tools.
3. Run some checks:
   - `sn_whoami` → returns **your** user and groups, not a service account
   - `sn_get_record` with `number: "INC0010001"` → the record, with `table: "incident"` inferred
   - `sn_query` on `incident` with `query: "caller_id=javascript:gs.getUserID()^active=true"`, `limit: 5`
   - `sn_search_knowledge` with `query: "reset password"` → note whether `source` is `knowledge_api` or `table`
   - `sn_query` on a table outside the profile, for example `sys_user_has_role` → `Table "sys_user_has_role" is not allowed.`
4. Confirm the user and profile in the container logs:
   ```bash
   az containerapp logs show -g $RG -n $APP --tail 50 | grep tool_call
   # {"event":"tool_call","profile":"itsm","user_name":"abel.tuter","tool":"sn_get_record",...,"is_error":false,"ms":312}
   ```

---

## 8. Phase 5 – Copilot Studio agents

### 8.1 Power Platform prerequisites
- **Environment:** use a dedicated environment (for example *ServiceNow Agents – Prod*), plus a separate Dev/Test environment.
- **DLP:** in Power Platform admin center > Policies > Data policies, make sure the MCP or custom connector for this server is in the allowed group (usually Business). ⚠️ Locked-down tenants often block custom MCP connectors by default.

### 8.2 Create one agent per process area
Repeat 8.2–8.5 for each profile you serve.

| Agent | Server URL | Audience |
|---|---|---|
| ServiceNow IT Service Desk | `https://snow-mcp.contoso.com/mcp/itsm` | IT fulfillers (`itil`) |
| ServiceNow Employee Help | `https://snow-mcp.contoso.com/mcp/esc` | All employees |
| ServiceNow Customer Service | `https://snow-mcp.contoso.com/mcp/csm` | CSM agents and account managers |
| ServiceNow CMDB | `https://snow-mcp.contoso.com/mcp/cmdb` | Infrastructure and operations |

1. Go to https://copilotstudio.microsoft.com and select the environment.
2. Select **Create > New agent**.
3. Name it (see the table) and add a description.
4. Make sure **generative orchestration** is on (Settings > Generative AI). MCP needs it.
5. Add instructions. The server already sends detailed, profile-specific tool guidance as MCP `instructions`, so the agent instructions can focus on tone, format and safety. For example, for ITSM:

```
You help IT staff with ServiceNow incidents, problems and changes. Use the ServiceNow tools for all
ServiceNow data; never invent ticket numbers, statuses or people.
- For a record number, call sn_get_record with just the number.
- Use sn_aggregate for "how many" and "average" questions instead of listing records.
- Keep lists short (limit ≤ 20) and show number, short description, state, priority and assigned to.
- Before any comment, work note, update or new record, show exactly what will change and ask the user to confirm.
- If a tool says the user doesn't have access, tell them; don't try another way around it.
```

For the employee agent, focus on "search knowledge first", "my requests" and approval confirmation. For CSM, mention account names and the QBR deck.

### 8.3 Add the MCP server as a tool (Manual OAuth against ServiceNow)
1. In the agent, select **Tools > Add a tool > New tool > Model Context Protocol**.
2. Fill in:

| Field | Value |
|---|---|
| Server name | `ServiceNow ITSM` (per agent) |
| Server description | For example `Look up and update ServiceNow incidents, problems and changes for the signed-in user.` (the orchestrator reads this to decide when to use the tool) |
| Server URL | `https://snow-mcp.contoso.com/mcp/itsm` (the agent's profile) |
| Authentication | **OAuth 2.0 → Manual** |

3. Fill in the Manual OAuth fields. They point **directly at ServiceNow** and are the same for every agent:

| Field | Value |
|---|---|
| Client ID | ServiceNow OAuth app Client ID (Phase 1) |
| Client Secret | ServiceNow OAuth app Client Secret (Phase 1) |
| Authorization URL | `https://<instance>.service-now.com/oauth_auth.do` |
| Token URL | `https://<instance>.service-now.com/oauth_token.do` |
| Refresh URL | `https://<instance>.service-now.com/oauth_token.do` |
| Scopes | leave empty, or `useraccount` ⚠️ (depends on your OAuth app and Access Policies) |

   Don't use "Dynamic discovery". This server doesn't publish OAuth metadata or a `/register` endpoint.

4. **Callback URL:** Copilot Studio shows a callback (redirect) URL. Add it to the ServiceNow OAuth app's **Redirect URL** field (Phase 1, 4.1). It must match exactly.
5. Select **Create**, then **Create new connection** and sign in. You'll be sent to the ServiceNow login.
6. On the Tools tab, check that the profile's tools appear (compare with `/health` and the `startup` log line). Turn off any tools you don't want the agent to use.

⚠️ If the token exchange fails, check how Copilot Studio sends client credentials. ServiceNow accepts them in the request body (`client_id`/`client_secret`). Also try toggling PKCE on the ServiceNow OAuth app.

### 8.4 Test in the Copilot Studio test pane
| Agent | Test prompt | Expected |
|---|---|---|
| any | "Who am I in ServiceNow?" | Your ServiceNow user and groups (`sn_whoami`) |
| itsm | "Show my open incidents" | List filtered to you (`sn_query`) |
| itsm | "What's the latest on INC0010023?" | Record (`sn_get_record`) and comments/work notes (`sn_get_journal`), or an access-denied message |
| itsm | "How many open P1 incidents are there by assignment group?" | `sn_aggregate` with `group_by` |
| itsm | "What's the average reassignment count for P1s this month?" | `sn_aggregate` with `avg_fields` |
| esc | "How do I reset my VPN password?" | Knowledge articles with links (`sn_search_knowledge`) |
| esc | "What's waiting for my approval?" | `sn_my_approvals` |
| csm | "Build a QBR deck for Acme for last quarter" | `sn_customer_qbr` summary ⚠️ (see below) |
| cmdb | "Which Linux servers are in London?" | `sn_find_tables` → `sn_query` on `cmdb_ci_linux_server` |
| itsm | "Close INC0010023" (read-only mode) | Refused / no write tool available |

Use the **activity map** to see which MCP tool ran and with which inputs.

⚠️ `sn_customer_qbr` returns a JSON summary plus the .pptx as an embedded MCP resource (base64 `blob`). Check whether your Copilot Studio version offers the file to the user. If it doesn't, the agent can still present the summary and talking points, and the deck can be generated from a desktop MCP client instead.

### 8.5 Agent settings
- **Authentication:** Settings > Security > Authentication → **Authenticate with Microsoft**. This makes sure users are signed in to M365. The ServiceNow OAuth is separate and per user, handled by the MCP connection.
- **Connection behavior:** make sure the MCP tool uses the **end user's** credentials, not the maker's. ⚠️ In the tool's settings, check that *credentials to use* = *User credentials*. Otherwise every user runs as the maker's ServiceNow identity, which defeats per-user OAuth.

---

## 9. Phase 6 – Publish to Microsoft 365 Copilot and Teams

For each agent:

1. In Copilot Studio, select **Publish**.
2. Under **Channels**, select **Teams and Microsoft 365 Copilot**, turn on **Make agent available in Microsoft 365 Copilot**, then select **Add**.
3. Set availability:
   - **Pilot:** share with a security group, or choose "Show to my teammates and shared users".
   - **Org-wide:** "Show to everyone in my org" needs admin approval.
4. **Admin approval:** in the Microsoft 365 admin center > Settings > Integrated apps (or Teams admin center > Manage apps), approve the agent and assign it to its audience (for example the ITSM agent to IT staff, the employee agent to everyone).
5. **User experience:**
   - The user opens M365 Copilot and picks the agent from the agents list (or @mentions it).
   - On the first ServiceNow request, a sign-in card appears. The user signs in to ServiceNow once per agent connection, and Copilot Studio caches and refreshes the token.

---

## 10. Phase 7 – Security hardening

### 10.1 Controls matrix
| Layer | Control | How |
|---|---|---|
| Identity | Per-user OAuth | ServiceNow OAuth app; Copilot tool uses user credentials; server in `SN_AUTH_MODE=user` |
| Authorization | ServiceNow ACLs and roles | Existing ACLs apply per user (the real boundary) |
| API scope | REST API Access Policies | Limit to Table, Stats and Knowledge APIs and specific tables |
| Table surface | Server allowlist and deny list | `SN_ALLOWED_TABLES` (names or `prefix*`), `SN_DENIED_TABLES`; each profile narrows further |
| Field surface | Field deny list | `SN_DENIED_FIELDS`: never returned, queried, grouped, sorted or written; inherited by child tables |
| Dot-walking | Every hop checked | With any restriction set, `caller_id.email` etc. must land on allowed tables and fields (resolved through `sys_dictionary`; fails closed). `RLQUERY` is refused. |
| Query scripts | `javascript:` allowlist | Only current-user and date helpers (Appendix B) |
| Tool surface | Profiles, read-only first | Each profile registers ≤ 20 tools; `SN_READ_ONLY=true` registers no write tools; disable more in Copilot Studio |
| Writes | Narrow by default | Write groups (`SN_WRITE_TOOLS`); generic writes only to `SN_WRITABLE_TABLES`; every field checked against the dictionary (unknown, read-only, system and denied fields refused); comments only on `task` tables; approvals only on the user's own pending approvals |
| Writes | Human confirmation | `readOnlyHint`/`destructiveHint` annotations plus tool descriptions and instructions that require confirmation; no delete tool exists |
| Input validation | Regex-checked identifiers | Table and field names, sys_ids and record numbers validated before use; `limit` capped (100 for queries); encoded queries ≤ 4,000 chars; 1 MiB request body |
| Output | Truncation | Long text cut to 2,000 characters in records and 4,000 in journal entries |
| Abuse | Rate limits | Server: `MCP_RATE_LIMIT` per caller per replica; ServiceNow inbound REST rate limits; gateway limit |
| Network | Static egress IP; HTTPS only | NAT Gateway → ServiceNow IP Access Control; `SN_INSTANCE` must be `https`; redirects never followed with a token |
| Edge | WAF | Front Door WAF / APIM |
| Secrets | None on the server | Client secret lives only in the Copilot Studio connection; tokens are never logged (hash only) |
| Audit | Per-call logs | Server `tool_call` JSON lines (profile, user, tool, outcome, written field names) → Log Analytics → Sentinel; ServiceNow transaction log |
| Supply chain | Pinned versions | Tagged git builds, `bun.lock` committed, Bun image pinned (`oven/bun:1.4.5`), ACR image scanning (Defender for Containers) |

### 10.2 Tables and fields to keep out of scope (examples)
`sys_user_has_role`, `sys_properties`, `sys_script*`, `sn_hr_*`, `sn_si_*` (security incidents), `sys_audit`, `cmdb_ci_appl_secret`, and any table holding PII or credentials. ServiceNow ACLs and REST API Access Policies are the source of truth. Because `SN_ALLOWED_TABLES` is an **allowlist**, these are excluded unless you add them or a pattern matches them. Without the allowlist, the model can read every table the user can, so always set it (startup warns if you don't).

Use `SN_DENIED_TABLES` for tables a broad pattern would otherwise match (`cmdb_ci*` matches `cmdb_ci_appl_secret`). Don't deny `sys_*` as a whole if any profile needs `sys_user` or `sys_user_group`: a deny always wins over the allowlist.

Use `SN_DENIED_FIELDS` for sensitive fields on tables you do allow, for example `sys_user.mobile_phone`, `sys_user.home_phone`, `*.u_ssn`, or `task.work_notes` for an employee-facing deployment.

### 10.3 Microsoft-side governance
- Power Platform DLP policies for the connector
- Purview audit for Copilot interactions
- Restrict each agent's sharing to its approved groups
- Review Copilot Studio analytics for unexpected tool use

---

## 11. Phase 8 – Operations

### 11.1 Monitoring and alerts
Container stdout goes to Log Analytics. Each `tools/call` writes one line:

```json
{"ts":"…","event":"tool_call","profile":"itsm","user_name":"abel.tuter","tool":"sn_update_record","table":"incident","status":200,
 "is_error":false,"sys_id":"…","fields":["short_description"],"ms":412}
```

`status` is the HTTP status of `/mcp`, which is 200 even when the tool failed. Use `is_error`, `error_kind` (`invalid_input`, `auth`, `acl`, `not_found`, `rate_limit`, `bad_request`, `timeout`, `network`, `upstream`, `internal`, `mcp_rate_limit`, `unauthorized`) and `sn_status` (the ServiceNow HTTP status; `0` means no response). Writes log the record's `sys_id` and the field **names**, never the values. `table` comes from the `table` argument, so lookups by record number log no table.

Example KQL:

```kusto
// Tool calls and errors by profile, user and tool
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "ca-snow-mcp"
| where Log_s has "\"event\":\"tool_call\""
| extend j = parse_json(Log_s)
| summarize calls = count(), errors = countif(tobool(j.is_error))
    by profile = tostring(j.profile), user = tostring(j.user_name), tool = tostring(j.tool), bin(TimeGenerated, 1h)
| order by calls desc
```

```kusto
// Errors by kind (auth, acl, rate_limit, timeout, ...)
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "ca-snow-mcp" and Log_s has "\"event\":\"tool_call\""
| extend j = parse_json(Log_s)
| where tobool(j.is_error)
| summarize count() by error_kind = tostring(j.error_kind), sn_status = toint(j.sn_status), bin(TimeGenerated, 10m)
```

```kusto
// Writes: who changed which record and which fields
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "ca-snow-mcp" and Log_s has "\"event\":\"tool_call\""
| extend j = parse_json(Log_s)
| where tostring(j.tool) in ("sn_create_record","sn_update_record","sn_add_comment","sn_add_work_note","sn_approve","sn_reject")
| project TimeGenerated, profile = tostring(j.profile), user = tostring(j.user_name), tool = tostring(j.tool),
    table = tostring(j.table), sys_id = tostring(j.sys_id), fields = j.fields, ok = not(tobool(j.is_error))
```

Suggested alerts:
| Alert | Condition |
|---|---|
| Replica unhealthy / restarts | Container App restart count > 3 in 15 min |
| Startup warnings | Any `servicenow-mcp:` warning line after a deployment |
| Auth failures spike | `error_kind in ("auth", "unauthorized")` > N in 10 min (ServiceNow 401s and `/mcp` 401s) |
| ACL denials | `error_kind == "acl"` > N per user per hour (users trying things they can't do) |
| Unusual volume | Calls per user > N per hour |
| Rate limiting | `error_kind == "rate_limit"` (instance) or `"mcp_rate_limit"` (this server's `MCP_RATE_LIMIT`) |
| Timeouts | `error_kind == "timeout"` > N in 10 min (ServiceNow slower than 30 s) |
| `unresolved` users | `user_name == "unresolved"` (token valid for tools but the `sys_user` lookup failing) |

### 11.2 Health probes
Use HTTP probes on `GET /health` (port 8080) for liveness and readiness. Add an external synthetic check that expects `401` from `POST /mcp/<profile>` without a token. A `401` means the app is up, the profile is served and auth is enforced.

### 11.3 Scaling
- The server is **stateless**: each request gets a new `McpServer` and transport, and tokens live in Copilot Studio. You can scale out freely, and restarts or deployments don't force users to reconnect.
- The metadata cache, the audit user cache and the rate limiter are **per replica**. More replicas mean a few more metadata lookups after scale-out, and an effective per-user limit of `MCP_RATE_LIMIT × replicas`.
- ServiceNow API latency is the bottleneck, not the server. Scale on HTTP concurrency (for example 50 concurrent requests per replica).
- Keep `min-replicas ≥ 1` to avoid cold-start timeouts in Copilot.
- ⚠️ The server doesn't drain in-flight requests on shutdown yet, so a revision swap can cut off a call in progress. Copilot usually retries; schedule deployments outside peak hours.

### 11.4 Secret rotation
1. Generate a new client secret in the ServiceNow OAuth app.
2. Update the Client Secret in every agent's MCP tool OAuth configuration, then republish the agents.
3. Users may need to sign in again if their existing refresh tokens are invalidated.
4. The server needs no change. If you use the optional `MCP_TOKEN` (service mode only), rotate it in Key Vault and restart the revision.

### 11.5 Upgrades
```bash
# bump "version" in package.json, then:
git tag v0.3.0 && git push --tags
az acr build -r $ACR -t snow-mcp:0.3.0 .
# Deploy to the test app / sub-prod first, run the section 7 and 8.4 tests, then:
az containerapp update -g $RG -n $APP --image $ACR.azurecr.io/snow-mcp:0.3.0
curl -s $BASE/health | jq .version
```
Use Container Apps **revisions** (multiple revision mode plus traffic splitting) if you want blue/green deployment. Keep MCP SDK, Hono and `@hono/mcp` updates in their own releases, and retest Streamable HTTP after each one. After an upgrade, compare the `startup` line's tool lists with the previous release: new tools may appear in a profile, and Copilot Studio may need the tool list refreshed.

### 11.6 Environments
| Env | ServiceNow | Azure | Copilot Studio | Profiles |
|---|---|---|---|---|
| Local | PDI, service mode | `bun run dev` | MCP Inspector / Claude Code | all, including `default` |
| Dev/Test | Sub-prod instance | `rg-snow-mcp-dev` | Dev environment | all, including `default` |
| Prod | Prod instance | `rg-snow-mcp-prod` | Prod environment | only those with agents |

Each environment gets its own ServiceNow OAuth app, hostname and Copilot connections.

---

## 12. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Container exits immediately | `SN_INSTANCE` missing or not `https`; service mode without credentials; `MCP_TOKEN` set in user mode; invalid value in `MCP_PROFILES`, `SN_WRITE_TOOLS`, `SN_READ_ONLY`, `MCP_RATE_LIMIT` | Read the `servicenow-mcp:` line in the logs and fix the env var |
| `/mcp/<profile>` returns 404 | Profile not in `MCP_PROFILES` (or misspelled); `/mcp` itself when `default` isn't served | Add it to `MCP_PROFILES`, or use the right path |
| `/mcp` returns 401 for all Copilot calls | Copilot not sending a token (connection not created, or maker credentials misconfigured) | Recreate the connection; check *User credentials* |
| HTTP 429 with "Rate limit exceeded: at most N tool calls per minute" | This server's `MCP_RATE_LIMIT` | Raise it (or `0` to turn off) if legitimate; check for a looping agent |
| `invalid_token` on Table API calls | ServiceNow OAuth app is "Securely scoped" (Zurich and later) | Add REST API Access Policies or set Broadly scoped |
| `ServiceNow 401 … sign in to ServiceNow again` | Token expired and not refreshed, or (service mode) basic auth restricted | Check the Copilot Studio Refresh URL; for service mode add `snc_basic_auth_api_access` |
| ServiceNow login shows redirect URI error | Redirect URL mismatch | Add each agent's exact Copilot Studio callback URL to the OAuth app |
| Copilot Studio connection fails after login | Token exchange rejected (client auth method or PKCE) | Check client ID/secret and token URL; toggle PKCE on the OAuth app |
| All users show as the same ServiceNow user | Tool configured with maker credentials | Set the tool to use end-user credentials |
| Tools not visible in Copilot Studio | Generative orchestration off, or DLP blocking | Turn it on; adjust the DLP policy |
| A profile has fewer tools than expected | Its tables aren't in `SN_ALLOWED_TABLES` (purpose-built tools need theirs: `kb_knowledge`, `sysapproval_approver`, `sn_customerservice_case` + `customer_account`), or write settings | Compare `/health` and the `startup` line; extend the allowlist |
| Write tools missing | `SN_READ_ONLY=true`; group not in `SN_WRITE_TOOLS`; generic tools need `SN_WRITABLE_TABLES` overlapping the profile's writable tables; `cmdb` never writes | Intended until set; read the startup warnings |
| `Table "x" is not allowed.` | Not in `SN_ALLOWED_TABLES`, not in the profile's tables, or in `SN_DENIED_TABLES` | Add it to the env allowlist (and the profile in `src/profiles.ts` if needed) |
| `"a.b" dot-walks into table "x", which is not allowed.` | A dot-walk lands on a table outside the allowlist | Allow that table, or query it directly |
| `Can't check the dot-walked field …` | The user can't read `sys_dictionary` (dot-walks fail closed) | Grant read on `sys_dictionary` / `sys_db_object` |
| `javascript:… is not allowed in queries` | A script expression outside the allowlist | Use the allowed helpers (Appendix B) or resolve the value first (`sn_whoami`) |
| `Nothing was written. Fields …` | Unknown, read-only, system or denied field in `values` | Check names with `sn_describe_table`; nothing was changed |
| Responses hang / time out | Gateway timeout below 30 s; cold start; slow ServiceNow | Raise gateway timeouts; min replicas ≥ 1; narrower queries (`error_kind: timeout`) |
| `ServiceNow 403 …` | User lacks role or ACL, or IP Access Control is blocking | Check roles; allowlist the NAT egress IP |
| `ServiceNow 429 …` | Inbound REST rate limit hit (after one retry) | Tune rate limits; tighten agent instructions (smaller queries, `sn_aggregate`) |
| Query returns everything | Invalid field in `query`; ServiceNow ignores invalid conditions by default | Set `glide.invalid_query.returns_no_rows` (4.4); check field names with `sn_describe_table` |
| `sn_describe_table` returns no fields | User can't read `sys_dictionary` / `sys_db_object`, or the table name is wrong | Grant read access; check the name with `sn_find_tables` |
| `sn_get_choices` returns no choices | Not a choice field, or choices are on a table outside the hierarchy | Parent tables are already checked; confirm the field type with `sn_describe_table` |
| `sn_get_record` by number: `Don't know which table uses the prefix …` | Custom prefix not in `sys_number` or the user can't read `sys_number` | Pass `table` as well, or grant read on `sys_number` |
| `sn_search_knowledge` returns `source: "table"` | Knowledge API plugin off, or refused by Access Policies | Fine as a fallback; enable `sn_km_api` for ranked results |
| `sn_get_journal` returns `format: "text"` | User can't read `sys_journal_field` | Fine as a fallback; grant read for structured entries |
| `sn_whoami` fails but other tools work | `javascript:` blocked in encoded queries on the instance | Add a small Scripted REST endpoint for the current user and point `sn_whoami` at it |
| Large or slow responses | No `fields`, or a high `limit` | Pass `fields` and a smaller `limit`; long text is already truncated |

---

## 13. Rollout plan and checklists

### 13.1 Phased rollout
| Phase | Duration | Scope | Exit criteria |
|---|---|---|---|
| 0. Build | 1 week | Deploy v0.2.0, Azure infra, sub-prod ServiceNow, read-only, one or two profiles | Section 7 tests pass |
| 1. Pilot | 2–3 weeks | 10–25 IT users on the `itsm` agent (and/or a small group on `esc`), read-only | No auth issues; useful answers; logs reviewed |
| 2. Expand | 2–4 weeks | Broader IT and service desk; employees on `esc`; narrow writes (`comments`, `approvals`) | Write confirmations working; no ACL bypasses |
| 3. Prod | Ongoing | Prod instance, generic writes where justified, `csm`/`cmdb` agents, alerts, runbook | Security sign-off; licensing confirmed |

### 13.2 Go-live checklist
**Server**
- [ ] Deployed from a tagged release; `/health` shows the expected `version`
- [ ] `bun test` and `bun check` pass on that tag; `bun.lock` committed
- [ ] Startup line shows the expected tools per profile and no unexpected warnings

**ServiceNow**
- [ ] OAuth app created; redirect URL includes every prod agent's Copilot Studio callback URL
- [ ] REST API Access Policies cover the Table, Stats (and optionally Knowledge) APIs, the profile tables and the metadata tables in 4.3
- [ ] Users can read the metadata tables (or the affected tools are turned off)
- [ ] `glide.invalid_query.returns_no_rows` decided and tested
- [ ] Inbound REST rate limits configured
- [ ] IP Access Control allows the NAT egress IP (if used)
- [ ] Licensing position confirmed in writing by the account team

**Azure**
- [ ] Image built from a pinned tag and scanned
- [ ] `SN_AUTH_MODE=user`, `SN_READ_ONLY` as planned, `SN_ALLOWED_TABLES` / `SN_DENIED_TABLES` / `SN_DENIED_FIELDS` set
- [ ] `MCP_PROFILES` lists only the profiles with agents (no `default` in prod)
- [ ] Write settings (`SN_WRITE_TOOLS`, `SN_WRITABLE_TABLES`) match the phase
- [ ] Custom domain and managed certificate bound
- [ ] HTTP probes on `/health`; min replicas ≥ 1; logs flowing to Log Analytics
- [ ] Alerts configured
- [ ] WAF or gateway in place (prod), with `Authorization` passed through and timeouts above 30 s

**Copilot**
- [ ] DLP allows the connector
- [ ] Generative orchestration on for each agent
- [ ] Each agent's MCP tool points at its profile URL, uses Manual OAuth against ServiceNow and **end-user** credentials
- [ ] Unneeded tools turned off
- [ ] Agent instructions include write confirmation and query limits
- [ ] Published to the Teams and M365 Copilot channel; admin-approved for each agent's audience

**Validation**
- [ ] `sn_whoami` returns the real user for at least 2 different test users
- [ ] A user without access to a record gets denied
- [ ] A table outside the profile is refused
- [ ] Audit log shows the correct `profile` and `user_name` for each call
- [ ] Read-only enforcement checked (or write confirmation checked)
- [ ] A container restart doesn't force users to sign in again

### 13.3 Runbook essentials
- **Owner:** _team / on-call rotation_
- **Restart:** `az containerapp revision restart -g <rg> -n <app> --revision <rev>`
- **Roll back:** `az containerapp update -g <rg> -n <app> --image <previous-tag>`
- **Turn writes off:** `az containerapp update -g <rg> -n <app> --set-env-vars SN_READ_ONLY=true`
- **Turn one area off:** remove it from `MCP_PROFILES` (its endpoint returns 404), or unpublish its agent
- **Block a table or field now:** add it to `SN_DENIED_TABLES` / `SN_DENIED_FIELDS`
- **Emergency disable:** set ingress to internal, or deactivate the ServiceNow OAuth app. Deactivating the OAuth app cuts all access immediately and invalidates every user's token.

---

## 14. Appendix A – Tools reference

All tools return JSON as text, except `sn_customer_qbr`, which adds a file. On failure they return `isError: true` with a message the model can act on: either an input problem caught before ServiceNow was called, or the ServiceNow error plus a hint (for example "Don't retry; tell the user they don't have access" for a 403). Long text values are truncated (2,000 characters in records, 4,000 in journal entries). `display_value` is `true` (labels, the default), `false` (raw values) or `all` (both).

### Core read tools (every profile)

#### `sn_whoami`
No params. Returns `sys_id, user_name, name, email, title, department` for the current token's user, plus `groups: [{ sys_id, name }]` (use the ids for "my team" queries, e.g. `assignment_groupIN<ids>`).

#### `sn_get_record`
One record by number (the table is inferred from the prefix through `sys_number`) or by table + sys_id.

| Param | Type | Default |
|---|---|---|
| `number` | e.g. `INC0010023` | – |
| `table` | string | required with `sys_id`; optional with `number` |
| `sys_id` | 32-char hex | – |
| `fields` | string[] (≤ 50, dot-walk allowed) | a default set |
| `display_value` | enum | `true` |

Pass exactly one of `number` or `sys_id`. Returns `{ table, record }` (plus a `note` when the default field set was used).

#### `sn_query`
| Param | Type | Default | Notes |
|---|---|---|---|
| `table` | string | – | |
| `query` | string (≤ 4,000) | – | Encoded query |
| `fields` | string[] (≤ 50) | a default set | Pass this to keep responses small |
| `order_by` | field | – | |
| `order_desc` | boolean | `false` | |
| `limit` | 1–100 | 20 | |
| `offset` | ≥ 0 | 0 | For paging |
| `display_value` | enum | `true` | |

Returns `{ count, offset, hasMore, records }`.

#### `sn_aggregate`
Counts and statistics through the Aggregate (stats) API.

| Param | Type |
|---|---|
| `table` | string |
| `query` | string (optional) |
| `group_by` | string[] (≤ 5, optional) |
| `avg_fields`, `sum_fields`, `min_fields`, `max_fields` | string[] (≤ 10 each, optional) |
| `having` | `{ aggregate: count\|avg\|sum\|min\|max, field, operator: > >= < <= = !=, value }` (optional) |
| `display_value` | enum |

Returns `{ count, avg?, sum?, min?, max? }`, or `{ groups: [{ count, <field>: value, ... }] }` sorted by count.

#### `sn_get_journal`
A record's comments (customer-visible) and work notes (internal), newest first.

| Param | Type | Default |
|---|---|---|
| `number` or `table` + `sys_id` | | – |
| `type` | `all` \| `comments` \| `work_notes` | `all` |
| `limit` | 1–100 | 20 |

Returns `{ table, sys_id, number, entries: [{ type, at, by, text }] }`, or the journal fields as formatted text when `sys_journal_field` can't be read.

#### `sn_search_knowledge` (needs `kb_knowledge` allowed)
| Param | Type | Default |
|---|---|---|
| `query` | keywords (2–200 chars) | – |
| `limit` | 1–20 | 5 |

Returns `{ source: "knowledge_api" | "table", articles: [{ number, title, snippet, sys_id, link }] }`. Read a full article with `sn_get_record`.

#### `sn_describe_table`
Lists fields, including inherited ones.

| Param | Type | Default |
|---|---|---|
| `table` | string | – |
| `search` | text in name or label | – |
| `include_inherited` | boolean | `true` |
| `types` | string[], e.g. `["reference"]` | – |

Returns `{ table, hierarchy, total, fields: [{ name, label, type, reference?, mandatory?, read_only?, definedOn }] }`. Denied fields are left out.

#### `sn_get_choices`
| Param | Type |
|---|---|
| `table` | string |
| `field` | string |

Returns `{ definedOn, choices: [{ value, label }] }`. Parent tables are checked automatically; labels use the user's language.

### Profile-specific read tools

#### `sn_find_tables` (`cmdb` and `default`)
| Param | Type | Default |
|---|---|---|
| `search` | string (2–80 chars) | – |
| `limit` | 1–50 | 20 |

Returns `[{ name, label, extends }]`, filtered by the allowlist.

#### `sn_my_approvals` (`esc` and `default`; needs `sysapproval_approver`)
| Param | Type | Default |
|---|---|---|
| `limit` | 1–50 | 20 |

Returns `[{ approval_sys_id, state, requested_on, due?, item: { table, number, short_description? } }]` for the current user's pending approvals (delegated approvals aren't included).

#### `sn_customer_qbr` (`csm` and `default`; needs `sn_customerservice_case` and `customer_account`)
Quarterly business review deck for one customer account: volume trend, priority/category mix, SLA compliance (when `task_sla` is allowed), resolution time, open backlog and next steps vs. the previous quarter.

| Param | Type | Default |
|---|---|---|
| `account` | name (exact or partial), number or sys_id | – |
| `quarter` | e.g. `2026-Q3` | current quarter to date |
| `highlights` | string[] (≤ 6) | derived from the data |
| `next_steps` | string[] (≤ 8) | suggested from the data |
| `prepared_by` | name on the title slide | – |

Returns a JSON summary plus the .pptx as an embedded resource (base64 `blob`).

### Write tools (only when enabled; see 6.5)

#### `sn_add_comment`, `sn_add_work_note` (group `comments`)
| Param | Type |
|---|---|
| `number` or `table` + `sys_id` | |
| `text` | string (1–4,000) |

Only on tables that extend `task`.

#### `sn_approve`, `sn_reject` (group `approvals`)
| Param | Type |
|---|---|
| `approval_sys_id` or `number` (the item awaiting approval, e.g. `RITM0010001`) | |
| `comment` | string; **required** for reject |

Only acts on the current user's own pending approvals.

#### `sn_create_record`, `sn_update_record` (group `generic`; `SN_WRITABLE_TABLES` only)
| Param | Type |
|---|---|
| `table` | string |
| `sys_id` | 32-char hex (update only) |
| `values` | object of field → value |

Update is a PATCH: only the given fields change. Every key is checked against the dictionary first; unknown, read-only, system and denied fields are refused and nothing is written. Both return `{ table, sys_id, number, values }` with the values as ServiceNow stored them.

There is intentionally **no delete tool**.

---

## 15. Appendix B – Encoded query cheat sheet

| Goal | Encoded query |
|---|---|
| Equals | `priority=1` |
| AND | `active=true^priority=1` |
| OR | `priority=1^ORpriority=2` |
| Contains | `short_descriptionLIKEvpn` |
| Starts with | `numberSTARTSWITHINC00` |
| In list | `stateIN1,2,3` |
| Empty / not empty | `assigned_toISEMPTY` / `assigned_toISNOTEMPTY` |
| Dot-walk a reference | `assigned_to.user_name=abel.tuter` (each hop must be on an allowed table) |
| Current user | `caller_id=javascript:gs.getUserID()` |
| My groups | `assignment_group=javascript:getMyGroups()` |
| Relative date | `opened_at>=javascript:gs.daysAgo(7)` or `opened_at>=javascript:gs.beginningOfThisMonth()` |
| Date comparison | `sys_created_on>2026-12-01 00:00:00` |
| Sort | `ORDERBYDESCsys_created_on` (or `sn_query`'s `order_by` / `order_desc`) |

**Allowed `javascript:` expressions:** `gs.getUserID()`, `gs.getUserName()`, `gs.getUser().getMyGroups()`, `gs.getUser().getID()`, `getMyGroups()`, `getMyAssignmentGroups()`, `gs.beginningOf…()` / `gs.endOf…()`, `gs.daysAgo(n)` and similar, and `gs.dateGenerate(…)`. Anything else is refused before the query reaches ServiceNow. Related-list conditions (`RLQUERY`) are refused while table or field restrictions are set.

Tip: build a filter in a ServiceNow list view, right-click the breadcrumb and choose **Copy query**.

---

## 16. Appendix C – Configuration reference

### 16.1 Container environment variables
| Variable | Required | Default | Example / notes |
|---|---|---|---|
| `SN_INSTANCE` | Yes | – | `dev12345` or `https://contoso.service-now.com` (must be `https`) |
| `SN_AUTH_MODE` | No | `service` | `user` for Copilot (forward the caller's bearer token) |
| `SN_USER` / `SN_PASSWORD` | Service mode (one auth method) | – | Basic auth for the integration user |
| `SN_TOKEN` | Service mode (one auth method) | – | OAuth access token; used instead of basic auth when set |
| `SN_ALLOWED_TABLES` | No (strongly recommended) | all tables | Comma-separated names or prefix patterns (`cmdb_ci_*`); profiles intersect with it |
| `SN_DENIED_TABLES` | No | none | Always blocked, even when the allowlist matches |
| `SN_DENIED_FIELDS` | No | none | `table.field`, `prefix*.field` or `*.field`; inherited by child tables |
| `SN_READ_ONLY` | No | `true` | Master switch: `false` lets the groups in `SN_WRITE_TOOLS` register |
| `SN_WRITE_TOOLS` | No | `generic` | `generic`, `comments`, `approvals` (comma-separated); ignored while read-only |
| `SN_WRITABLE_TABLES` | No | none | Tables the `generic` tools may write; empty = not registered |
| `MCP_PROFILES` | No | all | `default,itsm,esc,csm,cmdb`; leave out `default` to serve only `/mcp/<name>` |
| `MCP_RATE_LIMIT` | No | `120` | Tool calls per minute per caller token, per replica; `0` = off |
| `MCP_TOKEN` | No | – | Service mode only; clients send `Authorization: Bearer <MCP_TOKEN>` |
| `PORT` | No | `3000` | `8080` in the container (set by the Dockerfile) |

Fixed in code (not configurable yet): ServiceNow timeout 30 s, one retry of GETs on 429/503, 1 MiB request body, Bun idle timeout 120 s, metadata cache per caller.

### 16.2 Key URLs
| Purpose | URL |
|---|---|
| MCP endpoints (Copilot Studio Server URL, one per agent) | `https://snow-mcp.contoso.com/mcp/itsm`, `/mcp/esc`, `/mcp/csm`, `/mcp/cmdb` |
| Broad endpoint (dev/test only) | `https://snow-mcp.contoso.com/mcp` |
| Health | `https://snow-mcp.contoso.com/health` |
| ServiceNow authorize (Copilot Studio Authorization URL) | `https://<instance>.service-now.com/oauth_auth.do` |
| ServiceNow token (Copilot Studio Token / Refresh URL) | `https://<instance>.service-now.com/oauth_token.do` |
| OAuth redirect (ServiceNow OAuth app) | Copilot Studio callback URL(s) shown in the MCP tool setup |

### 16.3 Azure resources created
| Resource | Name (example) | Purpose |
|---|---|---|
| Resource group | `rg-snow-mcp-prod` | Container |
| VNet / subnet | `vnet-snow-mcp` / `snet-aca` | ACA integration |
| NAT Gateway + Public IP | `nat-snow-mcp` / `pip-snow-mcp-egress` | Static egress IP |
| Log Analytics | `law-snow-mcp` | Logs and audit |
| Container Registry | `acrsnowmcpXXXX` | Images |
| Managed identity | `id-snow-mcp` | ACR pull (and Key Vault, if used) |
| Container Apps env / app | `cae-snow-mcp` / `ca-snow-mcp` (optionally one app per profile) | Runtime |
| (Optional) Key Vault | `kv-snow-mcp-XXXX` | Only for service-mode secrets |
| (Optional) Front Door / APIM | — | WAF, rate limiting |

### 16.4 References
- Model Context Protocol: https://modelcontextprotocol.io
- MCP TypeScript SDK: https://github.com/modelcontextprotocol/typescript-sdk
- Hono: https://hono.dev · `@hono/mcp`: https://github.com/honojs/middleware/tree/main/packages/mcp
- Bun: https://bun.sh
- Copilot Studio – connect an existing MCP server: https://learn.microsoft.com/microsoft-copilot-studio/mcp-add-existing-server-to-agent
- Azure Container Apps docs: https://learn.microsoft.com/azure/container-apps/
- ServiceNow OAuth / REST API Access Policies: ServiceNow product docs for your release
- This repo: [`README.md`](../README.md), [`RECOMMENDATIONS.md`](RECOMMENDATIONS.md), [`coolify_deployment.md`](coolify_deployment.md)

---

## 17. Appendix D – Extending the server

### 17.1 Add a tool
1. Create `src/tools/<name>.ts` exporting a `RegisterTool` (pattern in 3.2). Call `policy.assertRead` / `assertFields` / `assertQuery` (or `assertWrite`) before any ServiceNow call, and `call.audit({ sys_id, fields })` in write tools.
2. Register it in `registerTools()` in `src/tools/index.ts`, behind a condition if it needs a specific table or write group.
3. Add it to the `tools` list of each profile in `src/profiles.ts` that should have it. The profile test fails if a profile goes over 20 tools or names a tool that doesn't exist.
4. Add tests in `test/tools.test.ts` against the mock ServiceNow.

Good candidates (see [`RECOMMENDATIONS.md`](RECOMMENDATIONS.md)):
- **Narrow write tools**: `sn_resolve_incident` (sets `state`, `close_code` and `close_notes` in one call), assign to a group or person. Models use narrow tools correctly more often than the generic `sn_update_record`.
- **Attachments**: `GET /api/now/attachment?sysparm_query=table_sys_id=<id>`
- **Delete**: `DELETE /api/now/table/{table}/{sys_id}`, annotated `destructiveHint: true`, behind its own write group. Not recommended for the Copilot agents.

### 17.2 Add or change a profile
Add an entry to `DEFINITIONS` in `src/profiles.ts` with a description, `tools`, `allowedTables`, optional `deniedTables`, `deniedFields`, `writableTables`, `writeTools`, and its own `instructions`. It's served at `/mcp/<name>` once it's in `MCP_PROFILES` (or when `MCP_PROFILES` is unset). Remember that the env allowlist must include the new profile's tables.

### 17.3 Planned server improvements
Tracked in [`RECOMMENDATIONS.md`](RECOMMENDATIONS.md#suggested-order); the ones that affect this guide:
- `SN_TIMEOUT_MS`: a configurable ServiceNow timeout, kept below Copilot Studio's own tool timeout
- Graceful shutdown for rolling revisions (11.3)
- A correlation ID per request, sent to ServiceNow, to trace a Copilot conversation into the transaction log
- The resolved table in audit lines for lookups by number
- A warning for unknown fields in encoded queries (until then, use 4.4)

### 17.4 MCP OAuth discovery (other clients)
Copilot Studio uses Manual OAuth, so the server doesn't need OAuth discovery. Clients that expect MCP authorization discovery (`/.well-known/oauth-protected-resource`, dynamic client registration), such as some desktop clients, can't connect in user mode unless you add it. `@hono/mcp` includes helpers for this.

### 17.5 Local stdio mode
For a local-only setup, add a `stdio.ts` that builds a client with `makeClient()` and a config with `loadConfig(Bun.env)`, then connects `createServer()` to `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`. Run it with `bun stdio.ts`. In stdio mode, log only to stderr.

### 17.6 Other runtimes
Because the server is built on Hono, most of it runs on Cloudflare Workers, Deno and similar runtimes. Replace `Bun.env`, `Bun.CryptoHasher` and `Bun.sleep` with the platform's equivalents and adjust the `export default`. You can also build a standalone binary with `bun build index.ts --compile --outfile servicenow-mcp`.

---
*Items marked ⚠️ depend on the specific version of the MCP SDK, Copilot Studio or your tenant configuration. Check them in Dev/Test before production.*
