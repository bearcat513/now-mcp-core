# Deploying servicenow-mcp with Coolify

> **Scope:** Run this server on a self-hosted [Coolify](https://coolify.io) (v4) instance, built from the repo's `Dockerfile`, behind Coolify's Traefik proxy with a Let's Encrypt certificate. This is an alternative to the Azure Container Apps setup in [`Custom__ServiceNow-MCP-Copilot-Azure-Implementation-Guide.md`](Custom__ServiceNow-MCP-Copilot-Azure-Implementation-Guide.md). The ServiceNow OAuth and Copilot Studio steps in that guide still apply.
> **Status markers:** ⚠️ = check this against your Coolify version before you rely on it.

---

## 1. What Coolify needs to know about this app

| Fact | Where it comes from | Why it matters in Coolify |
|---|---|---|
| Builds from `Dockerfile` (`oven/bun:1.4.5`) | `Dockerfile` | Use the **Dockerfile** build pack, not Nixpacks |
| Listens on **8080** in the container | `ENV PORT=8080` in `Dockerfile` | Set **Ports Exposes** to `8080` |
| `GET /health` returns 200 without calling ServiceNow | `src/app.ts` | Health check path |
| MCP endpoints: `/mcp` and `/mcp/<profile>` | `src/app.ts`, `src/profiles.ts` | The URL MCP clients use |
| Stateless, JSON responses (no SSE sessions) | `StreamableHTTPTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` | No sticky sessions or proxy buffering settings needed; replicas and rolling restarts are safe |
| Config comes only from env vars | `src/config.ts`, `.env.example` | Everything is set in Coolify's **Environment Variables** tab |
| Logs are JSON lines on stdout (startup + one `tool_call` line per call) | `index.ts`, `src/app.ts` | Visible in Coolify's **Logs** tab; ship them with a log drain to keep them |
| 120 s idle timeout for slow ServiceNow calls | `index.ts` | Traefik's defaults don't cut these off |
| Process fails fast on bad config | `index.ts` exits 1 | A bad env var shows up as a crash loop with the reason in the logs |

`.dockerignore` already keeps `.env`, `notes/`, `test/` and `*.md` out of the image.

---

## 2. Prerequisites

- A Coolify v4 instance with a server attached and its proxy (Traefik) running.
- A DNS name for the server, e.g. `snow-mcp.example.com`, with an **A record pointing at the Coolify server's IP**. Ports 80 and 443 must be reachable so Let's Encrypt can issue the certificate.
- Access to the Git repo (`github.com/bearcat513/now-mcp-core`) from Coolify: a **GitHub App** source (recommended) or a **deploy key**.
- ServiceNow credentials for the auth mode you choose (section 4).
- Coolify's servers can reach `https://<instance>.service-now.com` outbound.

---

## 3. Create the application

1. **Projects → (your project) → + New → Application**.
2. Pick the source:
   - **Private Repository (with GitHub App)**: install the Coolify GitHub App on the repo and select it. This also gives you push-to-deploy.
   - **Private Repository (with Deploy Key)**: add Coolify's public key as a read-only deploy key on the GitHub repo, then use `git@github.com:bearcat513/now-mcp-core.git`.
3. **Branch:** `main`, or a dedicated `release` branch if you only want reviewed builds deployed (see section 8).
4. **Build Pack:** `Dockerfile`. Base directory `/`, Dockerfile location `/Dockerfile`.
5. **Ports Exposes:** `8080`.
6. **Domains:** `https://snow-mcp.example.com`. The `https://` prefix tells Coolify to request a Let's Encrypt certificate and redirect HTTP to HTTPS.
7. Leave **Ports Mappings** empty. A host port mapping publishes the container directly on the server, bypassing Traefik and TLS.
8. Save, but don't deploy yet: set the environment variables first. The process exits on startup without `SN_INSTANCE` and credentials.

---

## 4. Environment variables

Set these under **Environment Variables** (one at a time or with **Developer view** as a `.env` block). Uncheck **Available at Buildtime** (older versions: **Build Variable?**) on the secrets: the Dockerfile doesn't need them, and build-time variables can end up in build logs and image layers. ⚠️ The label for this checkbox differs between Coolify versions.

Don't set `PORT`; the Dockerfile already sets it to 8080, matching **Ports Exposes**.

### Option A: user mode (recommended; per-user OAuth, e.g. Copilot Studio)

Each caller sends their own ServiceNow OAuth token as `Authorization: Bearer …`, and the server forwards it. Nothing secret is stored in Coolify.

```env
SN_INSTANCE=contoso                      # or https://contoso.service-now.com
SN_AUTH_MODE=user
SN_READ_ONLY=true
SN_ALLOWED_TABLES=incident,sc_req_item,sc_request,kb_knowledge,cmdb_ci,cmdb_ci_server,sys_user
SN_DENIED_FIELDS=sys_user.mobile_phone,sys_user.home_phone
MCP_RATE_LIMIT=120
# MCP_PROFILES=default,itsm,esc,csm,cmdb
```

`MCP_TOKEN` is not allowed in user mode (both use the `Authorization` header); startup fails if you set it.

### Option B: service mode (one integration user; e.g. Claude Code or internal tools)

Every call runs as the integration user, so anyone who can reach `/mcp` gets that user's access. On a public domain, **always set `MCP_TOKEN`**: the server doesn't require it, and without it `/mcp` is open to the internet.

```env
SN_INSTANCE=contoso
SN_AUTH_MODE=service
SN_USER=mcp.integration                  # secret
SN_PASSWORD=…                            # secret (or SN_TOKEN=… instead of user/password)
MCP_TOKEN=…                              # secret; generate with: openssl rand -base64 48
SN_READ_ONLY=true
SN_ALLOWED_TABLES=incident,change_request,problem,cmdb_ci_*,sys_user,kb_knowledge,sc_req_item,sysapproval_approver
MCP_RATE_LIMIT=120
```

Enable writes later only on purpose: `SN_READ_ONLY=false`, plus `SN_WRITE_TOOLS` and `SN_WRITABLE_TABLES` (see the README's Configuration table). Env var changes need a **Restart** (or redeploy) to take effect.

---

## 5. Health check

Coolify's health check runs **inside the container** with `curl` or `wget`. The `oven/bun:1.4.5` base image includes **neither** (checked with `docker run --rm --entrypoint sh oven/bun:1.4.5 -c 'command -v curl wget'`), so with the current `Dockerfile` a Coolify UI health check never passes and the deploy is marked unhealthy. Pick one:

- **Use Bun for the check (no extra packages):** add this to the `Dockerfile`, and turn off the health check in Coolify's UI so the two don't conflict. ⚠️ Confirm in your Coolify version that it honours a Dockerfile `HEALTHCHECK` for rolling updates.
  ```dockerfile
  HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD bun -e "fetch('http://127.0.0.1:8080/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
  ```
- **Install curl** in the `Dockerfile` (before `USER bun`): `RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*`. Then configure the check in Coolify under **Health Checks**: path `/health`, port `8080`, method `GET`, expected status `200`.

Either way, `/health` only shows that the process is up. It doesn't call ServiceNow, so it won't catch bad credentials or an unreachable instance. Use the checks in section 6 for that.

A passing health check also lets Coolify do **rolling updates**: the new container must be healthy before the old one is stopped.

---

## 6. Deploy and verify

Click **Deploy** and watch the build log. When it's running, the **Logs** tab should show a single `{"event":"startup",…}` line listing the instance, auth mode, allowed tables and the tools for each profile, plus any configuration warnings. Fix any warning before going further.

```bash
BASE=https://snow-mcp.example.com

# 1. Process up, TLS working
curl -s $BASE/health
# {"ok":true,"version":"…","instance":"https://contoso.service-now.com","authMode":"user",…}

# 2. Auth is enforced (expect 401)
curl -s -o /dev/null -w '%{http_code}\n' -X POST $BASE/mcp \
  -H "Accept: application/json, text/event-stream" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# 3. A real call reaches ServiceNow
#    user mode: TOKEN = a ServiceNow OAuth access token; service mode: TOKEN = $MCP_TOKEN
curl -s -X POST $BASE/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/json, text/event-stream" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"sn_whoami","arguments":{}}}'
```

Check 2 returns 401 in user mode, and in service mode when `MCP_TOKEN` is set. If it returns 200 in service mode, `/mcp` is unprotected: set `MCP_TOKEN` now.

Connect a client:

```bash
# Claude Code (service mode)
claude mcp add --transport http servicenow https://snow-mcp.example.com/mcp \
  --header "Authorization: Bearer $MCP_TOKEN"

# One profile only
claude mcp add --transport http servicenow-csm https://snow-mcp.example.com/mcp/csm \
  --header "Authorization: Bearer $MCP_TOKEN"
```

For Copilot Studio (user mode), use `https://snow-mcp.example.com/mcp` as the server URL and follow Phase 5 of the Azure guide; only the hostname changes.

---

## 7. Hardening

- **Keep `SN_ALLOWED_TABLES` set.** Without it, every table the caller can read is exposed (startup warns about this).
- **Restrict who can reach `/mcp`** if callers come from known IPs. Add a Traefik IP allowlist through the application's **Container Labels** ⚠️ (router names are generated by Coolify; copy the existing router name from the labels shown there):
  ```
  traefik.http.middlewares.snowmcp-ip.ipallowlist.sourcerange=203.0.113.0/24,198.51.100.10/32
  traefik.http.routers.<existing-https-router>.middlewares=snowmcp-ip
  ```
  Copilot Studio calls come from Microsoft's ranges, so an IP allowlist usually doesn't fit user mode with Copilot.
- **`/health` is public** and shows the instance URL, auth mode and tool counts. That's normally fine; if it isn't, restrict `/health` with a separate Traefik router or IP allowlist.
- **Rate limiting is per container** (`MCP_RATE_LIMIT`). With more than one replica or server, the effective limit multiplies.
- **Secrets:** keep `SN_PASSWORD`, `SN_TOKEN` and `MCP_TOKEN` only in Coolify, never in the repo. Rotate `MCP_TOKEN` by changing it in Coolify, restarting, and updating clients.
- **Coolify itself is now part of the trust boundary:** anyone with access to the Coolify project can read the env vars. Limit team membership accordingly.

---

## 8. Updates and rollbacks

- **Push-to-deploy:** with the GitHub App source, **Auto Deploy** redeploys on every push to the configured branch. For production, point the app at a `release` branch (or turn Auto Deploy off and deploy manually) so only reviewed commits ship.
- **Before you push:** `bun test` and `bun check`, then `docker build -t snow-mcp .` to catch Dockerfile problems before Coolify does.
- **Rollback:** the application's **Rollback** tab lists previous images; redeploy one from there. ⚠️ Coolify keeps a limited number of old images (configurable per server under Docker cleanup).
- **Bun version bumps:** the base image is pinned (`oven/bun:1.4.5`). Change it on purpose, together with `@types/bun` in `package.json`.

---

## 9. Logs and monitoring

- The **Logs** tab shows live stdout: the startup line and one JSON `tool_call` line per tool call (`user_name`, `tool`, `table`, `is_error`, `error_kind`, `sn_status`, `ms`). Tokens and written values are never logged.
- Container logs on the Coolify server are rotated, so they're not an audit trail. To keep them, configure a **Log Drain** on the server (Coolify supports New Relic, Axiom, Highlight and custom Fluent Bit) and filter on `"event":"tool_call"`.
- Use Coolify **Notifications** (email, Discord, Slack, Telegram, …) for failed deploys and unhealthy containers.

---

## 10. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Container restarts immediately; log says `servicenow-mcp: SN_INSTANCE is required` (or similar) | Missing or invalid env var | Fix the variable named in the message and restart |
| `MCP_TOKEN cannot be used with SN_AUTH_MODE=user` | Both set | Remove `MCP_TOKEN` in user mode |
| Deploy stuck as unhealthy, but `/health` works through the domain | Coolify health check can't run `curl`/`wget` in the image | See section 5 |
| `404 page not found` from Traefik, or the certificate is the Traefik default | DNS not pointing at the server yet, wrong domain, or **Ports Exposes** not `8080` | Fix DNS or settings and redeploy; check the proxy logs for ACME errors |
| `404 Not Found` (plain text) on `/mcp/<name>` | Profile not in `MCP_PROFILES`, or misspelled | Check the startup line for the served profiles |
| 401 on every `/mcp` call | Service mode: wrong or missing `MCP_TOKEN` header. User mode: no bearer token | Send `Authorization: Bearer …` |
| Tool results with `isError: true` and ServiceNow 401 | Bad integration credentials or expired user token | Check `SN_USER`/`SN_PASSWORD`/`SN_TOKEN`, or re-authenticate the user |
| `invalid_token` from ServiceNow in user mode | OAuth app is "securely scoped" with no REST API Access Policy | See section 4.2 of the Azure guide |
| 429 with `Retry-After` | `MCP_RATE_LIMIT` reached for that caller | Raise it or wait |
| Timeouts or `network` errors | Coolify server can't reach the instance, or ServiceNow IP allowlisting blocks it | Allow the Coolify server's outbound IP in ServiceNow; test with `curl` from the server |

---

## 11. Checklist

- [ ] DNS A record points at the Coolify server
- [ ] Application uses the Dockerfile build pack, **Ports Exposes** `8080`, domain with `https://`, no port mappings
- [ ] Env vars set; secrets not available at build time
- [ ] Service mode: `MCP_TOKEN` set
- [ ] `SN_ALLOWED_TABLES` set; `SN_READ_ONLY=true` unless writes are intended
- [ ] Health check passes (section 5)
- [ ] Startup line shows no warnings
- [ ] All three `curl` checks in section 6 behave as expected
- [ ] Auto Deploy points at the right branch
- [ ] Log drain configured if you need to keep audit logs
