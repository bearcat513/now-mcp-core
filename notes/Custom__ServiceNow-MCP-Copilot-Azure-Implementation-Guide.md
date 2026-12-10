# ServiceNow MCP Server for Microsoft 365 Copilot
### End-to-end implementation guide: Bun + Hono MCP server, Azure hosting, per-user OAuth, Copilot Studio

> **Scope:** A small, self-built ServiceNow MCP server (Bun + Hono + official MCP TypeScript SDK) running on Azure Container Apps. It uses per-user OAuth against ServiceNow, and a Copilot Studio agent published to Microsoft 365 Copilot and Teams uses it.
> **Why this pattern:** You don't need a Now Assist entitlement or assist consumption. It works on any ServiceNow release from Tokyo onward. Every action runs as the real user under ServiceNow ACLs. The server is a single file (`index.ts`) you own and can review.
> **Status markers:** ⚠️ = check this in your environment before you rely on it. These are things the docs don't fully cover, or that vary by tenant or version.

---

## Contents
1. [Architecture](#1-architecture)
2. [Prerequisites](#2-prerequisites)
3. [Phase 0 – Build the MCP server](#3-phase-0--build-the-mcp-server)
4. [Phase 1 – ServiceNow configuration](#4-phase-1--servicenow-configuration)
5. [Phase 2 – Azure foundation](#5-phase-2--azure-foundation)
6. [Phase 3 – Deploy the MCP server](#6-phase-3--deploy-the-mcp-server)
7. [Phase 4 – Validate the server](#7-phase-4--validate-the-server)
8. [Phase 5 – Copilot Studio agent](#8-phase-5--copilot-studio-agent)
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
 │ Copilot Studio agent     │──────────────────────────────┐
 │ (MCP tool, Manual OAuth) │   stores + refreshes the     │
 └────────────┬─────────────┘   user's ServiceNow token    │
              │ HTTPS  Streamable HTTP  POST /mcp           │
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
 │ /mcp  /health            │                              │
 └────────────┬─────────────┘                              │
              │ REST (Table / Stats API), forwarding the   │
              │ caller's bearer token                      │
              │ static egress IP via NAT Gateway           │
 ┌────────────▼─────────────┐                              │
 │ ServiceNow instance      │◀─────────────────────────────┘
 │ OAuth app + ACLs         │  /oauth_auth.do  /oauth_token.do
 └──────────────────────────┘
```

**Key difference from proxy-style MCP servers:** this server does **not** run an OAuth proxy. Copilot Studio does the OAuth flow **directly against ServiceNow** (Manual OAuth). Then it sends the user's ServiceNow access token to the MCP server as a bearer token, and the server forwards it on every ServiceNow call. As a result:

- The server stores no tokens, sessions or client secrets. It's fully stateless, restarts don't log users out, and scaling out is trivial.
- The ServiceNow OAuth client secret lives in the Copilot Studio connection, not in Azure.
- ServiceNow checks the token on every call, so an invalid or expired token fails at ServiceNow with a 401.

**OAuth flow (per user):**
1. On first use, Copilot Studio shows the user a sign-in card.
2. Copilot Studio sends the user to the ServiceNow `/oauth_auth.do` login page, where SSO and MFA apply.
3. ServiceNow redirects to the **Copilot Studio callback URL** with an authorization code.
4. Copilot Studio exchanges the code at `/oauth_token.do`, stores the tokens and refreshes them.
5. Each MCP request carries `Authorization: Bearer <token>`. The server forwards it, so ACLs, roles and the ServiceNow audit trail show the real person.

**How the model uses the tools** (also sent to the client as server `instructions`):
1. `sn_find_tables` – find the right table (for example "server" → `cmdb_ci_server`)
2. `sn_describe_table` – learn its fields, types and references
3. `sn_get_choices` – look up valid values for choice fields like `state`
4. `sn_query` / `sn_get_record` / `sn_aggregate` – read data
5. `sn_create_record` / `sn_update_record` – write data (only when enabled)

---

## 2. Prerequisites

### Licensing and access
| Area | Requirement |
|---|---|
| ServiceNow | Any release from Tokyo onward (PKCE needs San Diego or later). Admin access to the OAuth Application Registry. Users have roles for what they'll do, for example `itil`. Users can read `sys_db_object`, `sys_dictionary` and `sys_choice` (needed by the schema tools). |
| ServiceNow licensing | ⚠️ Ask your ServiceNow account team how your contract treats API access and AI-driven access for each user role. Get the answer in writing. |
| Microsoft | Copilot Studio license or capacity. M365 Copilot licenses for end users, or Copilot Studio pay-as-you-go message billing. Teams admin rights to approve the app. |
| Azure | Subscription with Contributor on a resource group. Rights to create ACR, Container Apps, VNet, NAT Gateway and (optionally) Key Vault. |
| Power Platform | Environment for the agent. DLP policy that allows the MCP connector. |
| DNS / TLS | A hostname you control, for example `snow-mcp.contoso.com` (optional but recommended). |

### Tooling
- [Bun](https://bun.sh) 1.1+ (local development)
- Azure CLI 2.60+ with the `containerapp` extension: `az extension add -n containerapp`
- Git and Docker (local testing only; ACR builds images in the cloud)
- `curl` and `jq` for testing
- MCP Inspector (`bunx @modelcontextprotocol/inspector`) for testing

### Decisions to make up front
| Decision | Recommendation |
|---|---|
| Read-only vs read/write at launch | Start read-only (`SN_READ_ONLY=true`, the default) |
| Which ServiceNow tables are in scope | Incident, KB, Request/RITM, CMDB CI (read), set with `SN_ALLOWED_TABLES` |
| Single vs multi-replica | The server is stateless, so either works. Start with 1–2 replicas, min ≥ 1 |
| Gateway in front (APIM/Front Door) | Optional for the pilot, recommended for production |

---

## 3. Phase 0 – Build the MCP server

### 3.1 Project setup
```bash
mkdir servicenow-mcp && cd servicenow-mcp
git init
bun init -y
bun add hono @hono/mcp @modelcontextprotocol/sdk zod
# copy index.ts into the project root
```

**Stack:** Bun runtime, Hono HTTP framework, the official MCP TypeScript SDK (v1), and `@hono/mcp` for the Streamable HTTP transport. Everything is in one file, `index.ts`.

### 3.2 How `index.ts` is organized
1. **Config** – reads env vars, builds `BASE_URL`, and chooses basic or OAuth auth.
2. **REST client** – `makeClient(authHeader)` returns `sn(path, { method, params, body })`. This thin `fetch` wrapper adds auth, sets `sysparm_exclude_reference_link=true`, throws on non-2xx responses and returns the `result` field.
3. **Helpers** – Zod schemas for table, field and sys_id; the allowlist check; `run()`, which wraps a handler and turns results and errors into MCP tool results; and `tableHierarchy()`.
4. **`createServer(sn)`** – builds an `McpServer` and registers the tools with `registerTool(name, { title, description, inputSchema, annotations }, handler)`.
5. **HTTP** – a Hono app with `/health`, optional bearer auth, and `/mcp`. For each request, `/mcp` creates a new server and `StreamableHTTPTransport`, then calls `transport.handleRequest(c)`.

Every tool follows the same pattern:

```ts
server.registerTool(
  "tool_name",
  {
    title: "Human title",
    description: "What the model should use it for",
    inputSchema: { table: tableName, /* ...zod fields */ },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ table }) =>
    run(async () => {
      assertTableAllowed(table);
      return sn(`/api/now/table/${table}`, { params: { /* sysparm_* */ } });
    })
);
```

### 3.3 Changes needed for hosted per-user mode
The base server uses one integration user. For Copilot, add an auth mode switch. Match the variable names below to the ones in your `index.ts`.

**a) Auth mode and startup check**
```ts
const AUTH_MODE = (Bun.env.SN_AUTH_MODE ?? "service") as "service" | "user";

// Service mode needs credentials; user mode needs none (tokens come per request).
if (AUTH_MODE === "service" && !serviceAuthHeader) {
  throw new Error("SN_USER/SN_PASSWORD or SN_TOKEN required when SN_AUTH_MODE=service");
}
if (AUTH_MODE === "user" && Bun.env.MCP_TOKEN) {
  throw new Error("MCP_TOKEN cannot be used with SN_AUTH_MODE=user (both use the Authorization header)");
}
```

**b) `/mcp` route: forward the caller's token**
```ts
app.all("/mcp", async (c) => {
  let authHeader = serviceAuthHeader;
  if (AUTH_MODE === "user") {
    const auth = c.req.header("authorization");
    if (!auth?.startsWith("Bearer ")) {
      return c.text("Unauthorized", 401, { "WWW-Authenticate": 'Bearer realm="servicenow-mcp"' });
    }
    authHeader = auth; // caller's ServiceNow token → ServiceNow
  }
  const server = createServer(makeClient(authHeader));
  const transport = new StreamableHTTPTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  return transport.handleRequest(c);
});
```
Register the `MCP_TOKEN` bearer middleware only in service mode.

**c) `sn_whoami` tool** (used for validation and by the agent)
```ts
server.registerTool(
  "sn_whoami",
  {
    title: "Current ServiceNow user",
    description: "Returns the ServiceNow user the current session is acting as.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () =>
    run(async () =>
      sn("/api/now/table/sys_user", {
        params: {
          sysparm_query: "sys_id=javascript:gs.getUserID()",
          sysparm_fields: "user_name,name,email,title,department",
          sysparm_limit: 1,
        },
      })
    )
);
```
⚠️ Some hardened instances restrict `javascript:` in encoded queries. If so, add a small Scripted REST endpoint that returns `gs.getUser()` details and call that.

**d) Audit logging** (one JSON line per tool call on stdout, picked up by Log Analytics)
```ts
const userCache = new Map<string, { user: string; exp: number }>();
const hash = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex").slice(0, 16);

async function resolveUser(authHeader: string): Promise<string> {
  const key = hash(authHeader);
  const hit = userCache.get(key);
  if (hit && hit.exp > Date.now()) return hit.user;
  try {
    const [u] = await makeClient(authHeader)("/api/now/table/sys_user", {
      params: { sysparm_query: "sys_id=javascript:gs.getUserID()", sysparm_fields: "user_name", sysparm_limit: 1 },
    });
    const user = u?.user_name ?? "unknown";
    userCache.set(key, { user, exp: Date.now() + 15 * 60_000 });
    return user;
  } catch { return "unresolved"; }
}

app.use("/mcp", async (c, next) => {
  const started = Date.now();
  let rpc: any;
  try { rpc = await c.req.raw.clone().json(); } catch {}
  await next();
  if (rpc?.method === "tools/call") {
    const auth = c.req.header("authorization") ?? "";
    console.log(JSON.stringify({
      ts: new Date().toISOString(),
      event: "tool_call",
      user_name: AUTH_MODE === "user" ? await resolveUser(auth) : Bun.env.SN_USER,
      tool: rpc.params?.name,
      table: rpc.params?.arguments?.table,
      status: c.res.status,
      ms: Date.now() - started,
    }));
  }
});
```
Never log the token itself, only the hash. ServiceNow also records every call under the real user (`syslog_transaction`, `sys_audit` for writes), and that remains the authoritative audit trail.

**e) Listen on the container port**
```ts
export default { port: Number(Bun.env.PORT ?? 3000), fetch: app.fetch };
```

### 3.4 Local development (service mode)
Use basic auth against a sub-prod instance or a Personal Developer Instance to develop and test the tools before you add OAuth. Create a `.env` file (Bun loads it automatically; don't commit it):

```bash
SN_INSTANCE=dev12345
SN_AUTH_MODE=service
SN_USER=mcp.integration
SN_PASSWORD=change-me
SN_ALLOWED_TABLES=incident,change_request,problem,cmdb_ci_server,sys_user,kb_knowledge,sc_req_item
# SN_READ_ONLY=false
# MCP_TOKEN=some-long-random-string
# PORT=3000
```

The integration user needs read ACLs on the target tables, read access to `sys_db_object`, `sys_dictionary` and `sys_choice`, and the `snc_basic_auth_api_access` role if your instance restricts REST basic auth (it does by default on newer PDIs).

```bash
bun --hot index.ts      # development, reloads on save
curl http://localhost:3000/health
# {"ok":true,"instance":"https://dev12345.service-now.com","readOnly":true}

bunx @modelcontextprotocol/inspector
```
In the Inspector, choose **Streamable HTTP**, enter `http://localhost:3000/mcp`, select **Connect**, then run `sn_find_tables` with `search: "incident"`.

Optional local client test with Claude Code:
```bash
claude mcp add --transport http servicenow http://localhost:3000/mcp
```

### 3.5 Local test of user mode
Get a user token from the ServiceNow OAuth app (Phase 1). For a quick test, use the password grant on a sub-prod instance, if your OAuth app allows it:
```bash
SN_TOKEN=$(curl -s https://dev12345.service-now.com/oauth_token.do \
  -d grant_type=password -d client_id=$CID -d client_secret=$CSECRET \
  -d username=abel.tuter -d password='***' | jq -r .access_token)

SN_AUTH_MODE=user bun index.ts
# In Inspector: Authentication → Bearer token = $SN_TOKEN, then run sn_whoami
```

### 3.6 Dockerfile
```dockerfile
FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY index.ts ./
ENV PORT=8080
EXPOSE 8080
USER bun
CMD ["bun", "index.ts"]
```
Commit `package.json`, `bun.lock`, `index.ts` and `Dockerfile`. Add `.env` to `.gitignore`. Tag releases (for example `v1.0.0`) and deploy only tagged builds.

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
| Redirect URL | **The Copilot Studio callback URL** (from Phase 5, step 8.3) |
| Refresh Token Lifespan | for example `604800` (7 days) to balance convenience and security |
| Access Token Lifespan | for example `1800` (30 min) |
| PKCE Required | ✅ only if Copilot Studio sends PKCE ⚠️ (test it; turn it off if the token exchange fails) |
| Active | ✅ |

> The redirect URL points to **Copilot Studio**, not to the MCP server, because Copilot Studio runs the OAuth flow and the MCP server only receives the resulting token. You get the callback URL when you create the MCP tool in Copilot Studio. Create the OAuth app now with a placeholder, then come back and set it.

### 4.2 Scope restriction / REST API Access Policies (Zurich and later)
With the default "Securely scoped" OAuth setting, Table API calls fail with `invalid_token`. Pick one option:

- **Option A (recommended):** Keep secure scoping and create **REST API Access Policies** (System Web Services > REST API Access Policies). They let this OAuth app reach the **Table API** and the **Aggregate/Stats API**. You can also restrict them to specific tables. Include `sys_db_object`, `sys_dictionary`, `sys_choice` and `sys_user` so the schema tools and `sn_whoami` work.
- **Option B (pilot only):** Set the OAuth app's **Scope Restriction** to *Broadly scoped*.

### 4.3 Users and roles
- Users sign in as themselves, so their existing roles and ACLs apply.
- Make sure target users have the roles they need, plus read access to `sys_db_object`, `sys_dictionary` and `sys_choice` for the schema tools. ⚠️ Many non-admin roles can't read `sys_dictionary` by default. Add a read ACL or a dedicated role if `sn_describe_table` comes back empty.
- You can give read-only pilot users `snc_read_only` as an extra guardrail.
- ⚠️ Ask your account team which license type each role consumes (fulfiller, requester, etc.).

### 4.4 Inbound protections
- **Inbound REST rate limits:** System Web Services > REST API Rate Limiting. Create a rule for this OAuth app or the user population, for example 1,000 requests per hour per user.
- **IP Address Access Control** (optional, recommended for prod): allow the Azure NAT Gateway egress IP from Phase 2 for API traffic. Test carefully so you don't lock out UI users. The OAuth login itself comes from the user's browser, not from Azure.

### 4.5 Phase 1 outputs
| Item | Where it goes |
|---|---|
| OAuth Client ID | Copilot Studio MCP tool (Manual OAuth) |
| OAuth Client Secret | Copilot Studio MCP tool (Manual OAuth) |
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
git checkout v1.0.0     # deploy tagged, reviewed builds only
```

### 6.2 Build the image in ACR
```bash
az acr build -r $ACR -t snow-mcp:1.0.0 .
```

### 6.3 Create the Container App
```bash
az containerapp create -g $RG -n $APP \
  --environment $ACA_ENV \
  --image $ACR.azurecr.io/snow-mcp:1.0.0 \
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
     SN_ALLOWED_TABLES=incident,sc_req_item,sc_request,kb_knowledge,cmdb_ci,cmdb_ci_server,sys_user

FQDN=$(az containerapp show -g $RG -n $APP --query properties.configuration.ingress.fqdn -o tsv)
echo "https://$FQDN"
```

Unlike proxy-based servers, this one needs no `MCP_BASE_URL` or callback route. The hostname matters only for the Copilot Studio Server URL.

### 6.4 Read-only mode for the pilot
Read-only is the default (`SN_READ_ONLY=true`): write tools aren't even registered. You don't need to override the command. To enable writes later:
```bash
az containerapp update -g $RG -n $APP --set-env-vars SN_READ_ONLY=false
```

### 6.5 Health probes
The server exposes `GET /health`. Configure HTTP liveness and readiness probes on `/health` port 8080 in the portal (Container App > Containers > Health probes) or with YAML (`az containerapp update --yaml`). In user mode, `/health` doesn't call ServiceNow, so it shows that the process is up, not that ServiceNow can be reached.

### 6.6 Custom domain and managed certificate (recommended)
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

### 6.7 Optional: Azure API Management / Front Door in front
Add these when you need a WAF, central rate limiting or IP filtering:
- **Front Door Premium + WAF:** simplest for public exposure. Lock the Container App ingress to Front Door with the `X-Azure-FDID` header check or Private Link.
- **APIM:** rate limits per subscription or caller, and request logging.
- ⚠️ **Streaming:** MCP Streamable HTTP can return `text/event-stream`. Make sure the gateway does **not buffer responses**. In APIM, set `buffer-response="false"` on the forward-request policy. Raise timeouts as needed.
- The gateway must pass the `Authorization` header through **unchanged**, because it holds the user's ServiceNow token. Don't put APIM's own auth on that header. If you need gateway auth, use a subscription key header instead.
- If you add a gateway, the Copilot Studio Server URL must use the **gateway** hostname.

---

## 7. Phase 4 – Validate the server

### 7.1 Check startup
```bash
az containerapp logs show -g $RG -n $APP --follow
```
The server exits at startup if `SN_INSTANCE` is missing, if `SN_AUTH_MODE=service` without credentials, or if `MCP_TOKEN` is set in user mode. Check these first if the revision is unhealthy.

### 7.2 Health check
```bash
BASE=https://snow-mcp.contoso.com
curl -s $BASE/health | jq
# {"ok":true,"instance":"https://yourinstance.service-now.com","readOnly":true}
```

### 7.3 Check that unauthenticated calls are rejected
```bash
curl -i -X POST $BASE/mcp \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
# Expect: 401 with WWW-Authenticate: Bearer
```

### 7.4 Check that a bad token is rejected by ServiceNow
```bash
curl -s -X POST $BASE/mcp \
  -H "Authorization: Bearer not-a-real-token" \
  -H "Accept: application/json, text/event-stream" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"sn_whoami","arguments":{}}}'
# Expect: a tool result with isError: true and a ServiceNow 401 message
```

### 7.5 End-to-end test with a real user token (before Copilot)
1. Get a user token (see 3.5) against the target instance.
2. In MCP Inspector, connect to `https://snow-mcp.contoso.com/mcp` with that bearer token.
3. Run some checks:
   - `sn_whoami` → returns **your** user, not a service account
   - `sn_query` on `incident` with `query: "caller_id=javascript:gs.getUserID()^active=true"`, `limit: 5`
   - `sn_describe_table` on `incident`
4. Confirm the user in the container logs:
   ```bash
   az containerapp logs show -g $RG -n $APP --tail 50 | grep tool_call
   ```

---

## 8. Phase 5 – Copilot Studio agent

### 8.1 Power Platform prerequisites
- **Environment:** use a dedicated environment (for example *ServiceNow Agents – Prod*), plus a separate Dev/Test environment.
- **DLP:** in Power Platform admin center > Policies > Data policies, make sure the MCP or custom connector for this server is in the allowed group (usually Business). ⚠️ Locked-down tenants often block custom MCP connectors by default.

### 8.2 Create the agent
1. Go to https://copilotstudio.microsoft.com and select the environment.
2. Select **Create > New agent**.
3. Name it **ServiceNow Assistant** and add a description.
4. Make sure **generative orchestration** is on (Settings > Generative AI). MCP needs it.
5. Add instructions, for example:

```
You help employees with ServiceNow. Use the ServiceNow tools to look up incidents,
requests, knowledge articles, and configuration items.
- Always use tools for ServiceNow data; never invent ticket numbers or statuses.
- Workflow: sn_find_tables → sn_describe_table → sn_get_choices → sn_query / sn_get_record / sn_aggregate.
- Use sn_whoami when the user says "my" or "me", or use encoded queries with javascript:gs.getUserID().
- Always pass `fields` and keep `limit` ≤ 20.
- Use sn_aggregate for counts and "how many" questions instead of listing records.
- When listing records, show number, short description, state, priority, and assigned to.
- Before creating or updating any record, summarize the change and ask the user to confirm.
- If a tool returns an access error, tell the user they may not have permission in ServiceNow.
```

### 8.3 Add the MCP server as a tool (Manual OAuth against ServiceNow)
1. In the agent, select **Tools > Add a tool > New tool > Model Context Protocol**.
2. Fill in:

| Field | Value |
|---|---|
| Server name | `ServiceNow` |
| Server description | `Query and manage ServiceNow incidents, requests, CMDB and knowledge for the signed-in user.` (the orchestrator reads this to decide when to use the tool) |
| Server URL | `https://snow-mcp.contoso.com/mcp` |
| Authentication | **OAuth 2.0 → Manual** |

3. Fill in the Manual OAuth fields. They point **directly at ServiceNow**:

| Field | Value |
|---|---|
| Client ID | ServiceNow OAuth app Client ID (Phase 1) |
| Client Secret | ServiceNow OAuth app Client Secret (Phase 1) |
| Authorization URL | `https://<instance>.service-now.com/oauth_auth.do` |
| Token URL | `https://<instance>.service-now.com/oauth_token.do` |
| Refresh URL | `https://<instance>.service-now.com/oauth_token.do` |
| Scopes | leave empty, or `useraccount` ⚠️ (depends on your OAuth app and Access Policies) |

   Don't use "Dynamic discovery". This server doesn't publish OAuth metadata or a `/register` endpoint.

4. **Callback URL:** Copilot Studio shows a callback (redirect) URL. Copy it into the ServiceNow OAuth app's **Redirect URL** field (Phase 1, 4.1). It must match exactly.
5. Select **Create**, then **Create new connection** and sign in. You'll be sent to the ServiceNow login.
6. On the Tools tab, check that the server's tools appear (`sn_find_tables`, `sn_describe_table`, `sn_get_choices`, `sn_query`, `sn_get_record`, `sn_aggregate`, `sn_whoami`). Turn off any tools you don't want the agent to use.

⚠️ If the token exchange fails, check how Copilot Studio sends client credentials. ServiceNow accepts them in the request body (`client_id`/`client_secret`). Also try toggling PKCE on the ServiceNow OAuth app.

### 8.4 Test in the Copilot Studio test pane
| Test prompt | Expected |
|---|---|
| "Who am I in ServiceNow?" | Your ServiceNow user (`sn_whoami`) |
| "Show my open incidents" | List filtered to you |
| "Get INC0010023" | Record details, or an access denied message if you lack ACL access |
| "How many open P1 incidents are there by assignment group?" | `sn_aggregate` result |
| "What fields are on the incident table?" | Schema (`sn_describe_table`) |
| "Close INC0010023" (read-only mode) | Refused / tool not available |

Use the **activity map** to see which MCP tool ran and with which inputs.

### 8.5 Agent settings
- **Authentication:** Settings > Security > Authentication → **Authenticate with Microsoft**. This makes sure users are signed in to M365. The ServiceNow OAuth is separate and per user, handled by the MCP connection.
- **Connection behavior:** make sure the MCP tool uses the **end user's** credentials, not the maker's. ⚠️ In the tool's settings, check that *credentials to use* = *User credentials*. Otherwise every user runs as the maker's ServiceNow identity, which defeats per-user OAuth.

---

## 9. Phase 6 – Publish to Microsoft 365 Copilot and Teams

1. In Copilot Studio, select **Publish**.
2. Under **Channels**, select **Teams and Microsoft 365 Copilot**, turn on **Make agent available in Microsoft 365 Copilot**, then select **Add**.
3. Set availability:
   - **Pilot:** share with a security group, or choose "Show to my teammates and shared users".
   - **Org-wide:** "Show to everyone in my org" needs admin approval.
4. **Admin approval:** in the Microsoft 365 admin center > Settings > Integrated apps (or Teams admin center > Manage apps), approve the agent and assign it to the pilot group.
5. **User experience:**
   - The user opens M365 Copilot and picks **ServiceNow Assistant** from the agents list (or @mentions it).
   - On the first ServiceNow request, a sign-in card appears. The user signs in to ServiceNow once, and Copilot Studio caches and refreshes the token.

---

## 10. Phase 7 – Security hardening

### 10.1 Controls matrix
| Layer | Control | How |
|---|---|---|
| Identity | Per-user OAuth | ServiceNow OAuth app; Copilot tool uses user credentials; server in `SN_AUTH_MODE=user` |
| Authorization | ServiceNow ACLs and roles | Existing ACLs apply per user (the real boundary) |
| API scope | REST API Access Policies | Limit to Table/Stats APIs and specific tables |
| Table surface | Server allowlist | `SN_ALLOWED_TABLES` (second layer behind ACLs) |
| Tool surface | Read-only first, disable unneeded tools | `SN_READ_ONLY=true` (write tools not registered); disable tools in Copilot Studio |
| Writes | Human confirmation | `readOnlyHint`/`destructiveHint` annotations plus agent instructions; no delete tool exists |
| Input validation | Regex-checked identifiers | Table and field names and sys_ids are validated before use; `limit` capped at 100 |
| Network | Static egress IP | NAT Gateway → ServiceNow IP Access Control |
| Edge | WAF and rate limiting | Front Door WAF / APIM |
| Secrets | None on the server | Client secret lives only in the Copilot Studio connection; tokens are never logged (hash only) |
| Abuse | Rate limits | ServiceNow inbound REST rate limit rules plus a gateway limit |
| Audit | Per-call logs | Server `tool_call` JSON lines → Log Analytics → Sentinel; ServiceNow transaction log |
| Supply chain | Pinned versions | Tagged git builds, `bun.lock` committed, ACR image scanning (Defender for Containers) |

### 10.2 Tables to keep out of scope (examples)
`sys_user_has_role`, `sys_properties`, `sys_script*`, `sn_hr_*`, `sn_si_*` (security incidents), `sys_audit`, and any table holding PII or credentials. ServiceNow ACLs and REST API Access Policies are the source of truth. Because `SN_ALLOWED_TABLES` is an **allowlist**, these are excluded unless you add them. Without the allowlist, the model can read every table the user can, so always set it.

### 10.3 Microsoft-side governance
- Power Platform DLP policies for the connector
- Purview audit for Copilot interactions
- Restrict agent sharing to approved groups
- Review Copilot Studio analytics for unexpected tool use

---

## 11. Phase 8 – Operations

### 11.1 Monitoring and alerts
Container stdout goes to Log Analytics. Example KQL:

```kusto
// Tool calls by user (audit lines are JSON on stdout)
ContainerAppConsoleLogs_CL
| where ContainerAppName_s == "ca-snow-mcp"
| where Log_s has "\"event\":\"tool_call\""
| extend j = parse_json(Log_s)
| summarize calls = count(), errors = countif(tobool(j.is_error))  // status is the HTTP status: 200 even when a tool fails
    by user = tostring(j.user_name), tool = tostring(j.tool), table = tostring(j.table), bin(TimeGenerated, 1h)
| order by calls desc
```

Suggested alerts:
| Alert | Condition |
|---|---|
| Replica unhealthy / restarts | Container App restart count > 3 in 15 min |
| Auth failures spike | `error_kind in ("auth", "unauthorized")` > N in 10 min (ServiceNow 401s and `/mcp` 401s) |
| Unusual volume | Calls per user > N per hour |
| ServiceNow 429s | `error_kind == "rate_limit"` (instance) or `"mcp_rate_limit"` (this server's `MCP_RATE_LIMIT`) |
| `unresolved` users | `user_name == "unresolved"` (token valid for tools but `sn_whoami` lookup failing) |

### 11.2 Health probes
Use HTTP probes on `GET /health` (port 8080) for liveness and readiness. Add an external synthetic check that expects `401` from `POST /mcp` without a token. A `401` means the app is up and auth is enforced.

### 11.3 Scaling
- The server is **stateless**: each request gets a new `McpServer` and transport, and tokens live in Copilot Studio. You can scale out freely, and restarts or deployments don't force users to reconnect.
- ServiceNow API latency is the bottleneck, not the server. Scale on HTTP concurrency (for example 50 concurrent requests per replica).
- Keep `min-replicas ≥ 1` to avoid cold-start timeouts in Copilot.
- The `resolveUser` cache is per replica. That only costs an extra lookup per replica.

### 11.4 Secret rotation
1. Generate a new client secret in the ServiceNow OAuth app.
2. Update the Client Secret in the Copilot Studio MCP tool's OAuth configuration, then republish the agent.
3. Users may need to sign in again if their existing refresh tokens are invalidated.
4. The server needs no change. If you use the optional `MCP_TOKEN` (service mode only), rotate it in Key Vault and restart the revision.

### 11.5 Upgrades
```bash
git tag v1.1.0 && git push --tags
az acr build -r $ACR -t snow-mcp:1.1.0 .
# Deploy to the test app / sub-prod first, run the section 7 and 8.4 tests, then:
az containerapp update -g $RG -n $APP --image $ACR.azurecr.io/snow-mcp:1.1.0
```
Use Container Apps **revisions** (multiple revision mode plus traffic splitting) if you want blue/green deployment. Keep MCP SDK, Hono and `@hono/mcp` updates in their own releases, and retest Streamable HTTP after each one.

### 11.6 Environments
| Env | ServiceNow | Azure | Copilot Studio |
|---|---|---|---|
| Local | PDI, service mode | `bun --hot index.ts` | MCP Inspector / Claude Code |
| Dev/Test | Sub-prod instance | `rg-snow-mcp-dev` | Dev environment |
| Prod | Prod instance | `rg-snow-mcp-prod` | Prod environment |

Each environment gets its own ServiceNow OAuth app, hostname and Copilot connection.

---

## 12. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Container exits immediately | `SN_INSTANCE` missing; service mode without credentials; `MCP_TOKEN` set in user mode | Fix env vars and check the logs |
| `/mcp` returns 401 for all Copilot calls | Copilot not sending a token (connection not created, or maker credentials misconfigured) | Recreate the connection; check *User credentials* |
| `invalid_token` on Table API calls | ServiceNow OAuth app is "Securely scoped" (Zurich and later) | Add REST API Access Policies or set Broadly scoped |
| `401 Required to provide Auth information` | Token expired and not refreshed, or (service mode) basic auth restricted | Check Copilot Studio Refresh URL; for service mode add `snc_basic_auth_api_access` |
| ServiceNow login shows redirect URI error | Redirect URL mismatch | ServiceNow redirect must exactly equal the Copilot Studio callback URL |
| Copilot Studio connection fails after login | Token exchange rejected (client auth method or PKCE) | Check client ID/secret and token URL; toggle PKCE on the OAuth app |
| All users show as the same ServiceNow user | Tool configured with maker credentials | Set the tool to use end-user credentials |
| Tools not visible in Copilot Studio | Generative orchestration off, or DLP blocking | Turn it on; adjust the DLP policy |
| Responses hang / time out | Gateway buffering streaming responses; cold start | Disable buffering; min replicas ≥ 1; raise timeouts |
| 403 from ServiceNow | User lacks role or ACL, or IP Access Control is blocking | Check roles; allowlist the NAT egress IP |
| 429 from ServiceNow | Inbound REST rate limit hit | Tune rate limits; tighten agent instructions (smaller queries, `sn_aggregate`) |
| Query returns everything | Invalid field in `query`; ServiceNow ignores invalid conditions by default | Check field names with `sn_describe_table` |
| `sn_describe_table` returns no fields | User can't read `sys_dictionary` / `sys_db_object`, or the table name is wrong | Grant read access; check the name with `sn_find_tables` |
| `sn_get_choices` returns `[]` | Choices live on a parent table, or the field isn't a choice field | Try `task` for `state` |
| `sn_whoami` fails but other tools work | `javascript:` blocked in encoded queries | Use a Scripted REST endpoint (see 3.3c) |
| `Table "x" is not allowed` | Not in `SN_ALLOWED_TABLES` | Add it and update the Container App |
| Write tools missing | `SN_READ_ONLY=true` | Intended. Set `false` when you're ready for writes |
| Large or slow responses | No `fields`, or a high `limit` | Pass `fields` and a smaller `limit` (instructions) |

---

## 13. Rollout plan and checklists

### 13.1 Phased rollout
| Phase | Duration | Scope | Exit criteria |
|---|---|---|---|
| 0. Build | 1 week | Server code changes (3.3), local tests, Azure infra, sub-prod ServiceNow, read-only | Section 7 tests pass |
| 1. Pilot | 2–3 weeks | 10–25 IT users, read-only, Copilot | No auth issues; useful answers; logs reviewed |
| 2. Expand | 2–4 weeks | Broader IT and service desk; selected writes (for example add work notes, via a narrow domain tool) | Write confirmations working; no ACL bypasses |
| 3. Prod | Ongoing | Prod instance, org groups, alerts, runbook | Security sign-off; licensing confirmed |

### 13.2 Go-live checklist
**Server code**
- [ ] `SN_AUTH_MODE=user` path implemented and tested; `MCP_TOKEN` refused in user mode
- [ ] `sn_whoami` tool added
- [ ] Audit logging logs user, tool and table, never tokens
- [ ] Code reviewed; release tagged; `bun.lock` committed

**ServiceNow**
- [ ] OAuth app created, redirect URL = prod Copilot Studio callback URL
- [ ] REST API Access Policies scoped to the required APIs and tables (including `sys_db_object`, `sys_dictionary`, `sys_choice`, `sys_user`)
- [ ] Users can read the schema tables (or schema tools are turned off)
- [ ] Inbound REST rate limits configured
- [ ] IP Access Control allows the NAT egress IP (if used)
- [ ] Licensing position confirmed in writing by the account team

**Azure**
- [ ] Image built from a pinned tag and scanned
- [ ] `SN_AUTH_MODE=user`, `SN_READ_ONLY=true`, `SN_ALLOWED_TABLES` set
- [ ] Custom domain and managed certificate bound
- [ ] HTTP probes on `/health`; min replicas ≥ 1; logs flowing to Log Analytics
- [ ] Alerts configured
- [ ] WAF or gateway in place (prod), with streaming buffering off and `Authorization` passed through

**Copilot**
- [ ] DLP allows the connector
- [ ] Generative orchestration on
- [ ] MCP tool uses Manual OAuth against ServiceNow and **end-user** credentials
- [ ] Unneeded tools turned off
- [ ] Agent instructions include write confirmation and query limits
- [ ] Published to the Teams and M365 Copilot channel; admin-approved for the target group

**Validation**
- [ ] `sn_whoami` returns the real user for at least 2 different test users
- [ ] A user without access to a record gets denied
- [ ] Audit log shows the correct `user_name` for each call
- [ ] Read-only enforcement checked (or write confirmation checked)
- [ ] A container restart doesn't force users to sign in again

### 13.3 Runbook essentials
- **Owner:** _team / on-call rotation_
- **Restart:** `az containerapp revision restart -g <rg> -n <app> --revision <rev>`
- **Roll back:** `az containerapp update -g <rg> -n <app> --image <previous-tag>`
- **Turn writes off:** `az containerapp update -g <rg> -n <app> --set-env-vars SN_READ_ONLY=true`
- **Emergency disable:** set ingress to internal, or deactivate the ServiceNow OAuth app. Deactivating the OAuth app cuts all access immediately and invalidates every user's token.

---

## 14. Appendix A – Tools reference

All tools return JSON as text. On failure they return `isError: true` with the ServiceNow error message so the model can correct itself.

### `sn_find_tables` (read)
Searches tables by name or label.

| Param | Type | Default |
|---|---|---|
| `search` | string (min 2 chars) | – |
| `limit` | 1–50 | 20 |

Returns `[{ name, label, extends }]`, filtered by the allowlist.

### `sn_describe_table` (read)
Lists all fields on a table, including inherited ones (it walks `super_class`, for example `incident → task`).

| Param | Type |
|---|---|
| `table` | string |

Returns `{ table, hierarchy, fields: [{ name, label, type, reference?, mandatory?, read_only?, definedOn }] }`.

### `sn_get_choices` (read)
Returns the valid values for a choice field.

| Param | Type |
|---|---|
| `table` | string |
| `field` | string |

Returns `[{ value, label }]`. If the result is empty, the choices may be defined on the parent table (try `task` for `state`).

### `sn_query` (read)
Queries any allowed table.

| Param | Type | Default | Notes |
|---|---|---|---|
| `table` | string | – | |
| `query` | string | – | Encoded query |
| `fields` | string[] | all | Always pass this to keep responses small |
| `limit` | 1–100 | 20 | |
| `offset` | ≥0 | 0 | For paging |
| `display_value` | `true` \| `false` \| `all` | `true` | Labels vs raw values |

Returns `{ count, offset, hasMore, records }`.

### `sn_get_record` (read)
| Param | Type | Default |
|---|---|---|
| `table` | string | – |
| `sys_id` | 32-char hex | – |
| `fields` | string[] | all |
| `display_value` | enum | `true` |

### `sn_aggregate` (read)
Counts records through the Aggregate (stats) API.

| Param | Type |
|---|---|
| `table` | string |
| `query` | string (optional) |
| `group_by` | string[] (optional) |
| `display_value` | enum |

### `sn_whoami` (read, added in 3.3c)
No params. Returns `user_name, name, email, title, department` for the current token's user.

### `sn_create_record` (write — only if `SN_READ_ONLY=false`)
| Param | Type |
|---|---|
| `table` | string |
| `values` | object of field → value |

### `sn_update_record` (write — only if `SN_READ_ONLY=false`)
PATCH: only the given fields change.

| Param | Type |
|---|---|
| `table` | string |
| `sys_id` | 32-char hex |
| `values` | object of field → value |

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
| Dot-walk a reference | `assigned_to.user_name=abel.tuter` |
| Current user | `caller_id=javascript:gs.getUserID()` |
| Date comparison | `sys_created_on>2026-12-01 00:00:00` |
| Sort | `ORDERBYDESCsys_created_on` |

Tip: build a filter in a ServiceNow list view, right-click the breadcrumb and choose **Copy query**.

---

## 16. Appendix C – Configuration reference

### 16.1 Container environment variables
| Variable | Required | Default | Example / notes |
|---|---|---|---|
| `SN_INSTANCE` | Yes | – | `dev12345` or `https://contoso.service-now.com` (no trailing slash) |
| `SN_AUTH_MODE` | No | `service` | `user` for Copilot (forward the caller's bearer token) |
| `SN_USER` / `SN_PASSWORD` | Service mode (one auth method) | – | Basic auth for the integration user |
| `SN_TOKEN` | Service mode (one auth method) | – | OAuth access token; used instead of basic auth when set |
| `SN_READ_ONLY` | No | `true` | `false` registers create/update tools |
| `SN_ALLOWED_TABLES` | No (strongly recommended) | all tables | Comma-separated allowlist |
| `MCP_TOKEN` | No | – | Service mode only; clients send `Authorization: Bearer <MCP_TOKEN>` |
| `PORT` | No | `3000` | Set `8080` in the container |

### 16.2 Key URLs
| Purpose | URL |
|---|---|
| MCP endpoint (Copilot Studio Server URL) | `https://snow-mcp.contoso.com/mcp` |
| Health | `https://snow-mcp.contoso.com/health` |
| ServiceNow authorize (Copilot Studio Authorization URL) | `https://<instance>.service-now.com/oauth_auth.do` |
| ServiceNow token (Copilot Studio Token / Refresh URL) | `https://<instance>.service-now.com/oauth_token.do` |
| OAuth redirect (ServiceNow OAuth app) | Copilot Studio callback URL shown in the MCP tool setup |

### 16.3 Azure resources created
| Resource | Name (example) | Purpose |
|---|---|---|
| Resource group | `rg-snow-mcp-prod` | Container |
| VNet / subnet | `vnet-snow-mcp` / `snet-aca` | ACA integration |
| NAT Gateway + Public IP | `nat-snow-mcp` / `pip-snow-mcp-egress` | Static egress IP |
| Log Analytics | `law-snow-mcp` | Logs and audit |
| Container Registry | `acrsnowmcpXXXX` | Images |
| Managed identity | `id-snow-mcp` | ACR pull (and Key Vault, if used) |
| Container Apps env / app | `cae-snow-mcp` / `ca-snow-mcp` | Runtime |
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

---

## 17. Appendix D – Extending the server

### 17.1 Add a tool
Copy the pattern in 3.2. Good candidates:
- **Attachments** – `GET /api/now/attachment?sysparm_query=table_sys_id=<id>`
- **Journal / work notes** – query `sys_journal_field` with `element_id=<sys_id>`
- **Domain tools** – for example `resolve_incident`, which sets `state`, `close_code` and `close_notes` in one call, or `add_work_note`. Models use narrow tools correctly more often, so prefer these when you first enable writes.
- **Delete** – `DELETE /api/now/table/{table}/{sys_id}`, annotated `destructiveHint: true`, behind its own env flag. Not recommended for the Copilot agent.

### 17.2 Add a resource
If your client uses resources, expose table data as a resource template (example: the table hierarchy):

```ts
import { ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";

server.registerResource(
  "table-hierarchy",
  new ResourceTemplate("servicenow://hierarchy/{table}", { list: undefined }),
  { title: "Table hierarchy", mimeType: "application/json" },
  async (uri, { table }) => ({
    contents: [{ uri: uri.href, text: JSON.stringify(await tableHierarchy(sn, String(table))) }],
  })
);
```
Copilot Studio mainly uses tools. Resources are more useful for desktop clients.

### 17.3 MCP OAuth discovery (other clients)
Copilot Studio uses Manual OAuth, so the server doesn't need OAuth discovery. Clients that expect MCP authorization discovery (`/.well-known/oauth-protected-resource`, dynamic client registration), such as some desktop clients, can't connect in user mode unless you add it. `@hono/mcp` includes helpers for this.

### 17.4 Local stdio mode
For a local-only setup, export `createServer` and `makeClient` from `index.ts`. Add a `stdio.ts` that reuses `createServer()` with `StdioServerTransport` from `@modelcontextprotocol/sdk/server/stdio.js`, then run `bun stdio.ts`. In stdio mode, log only to stderr.

### 17.5 Other runtimes
Because the server is built on Hono, the same code runs on Cloudflare Workers, Deno and similar runtimes. Replace `Bun.env` with the platform's env access and adjust the `export default`. You can also build a standalone binary with `bun build index.ts --compile --outfile servicenow-mcp`.

---
*Items marked ⚠️ depend on the specific version of the MCP SDK, Copilot Studio or your tenant configuration. Check them in Dev/Test before production.*
