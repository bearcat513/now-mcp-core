# Adding servicenow-mcp to Claude Desktop

This guide connects the Claude Desktop app (macOS or Windows) to this server, so Claude can use the ServiceNow tools in chat. It covers every endpoint: the default `/mcp`, the process-area profiles (`/mcp/itsm`, `/mcp/esc`, `/mcp/csm`, `/mcp/cmdb`) and the development toolkit at `/mcp/dev`.

The server only speaks **Streamable HTTP**. Claude Desktop can reach it in two ways:

| Option | When to use it | Auth it supports |
|---|---|---|
| **A. Local bridge** (`mcp-remote` in `claude_desktop_config.json`) | The server runs on your machine or a private network (the usual case for development) | None, or a bearer token (`MCP_TOKEN` in service mode, or a ServiceNow OAuth token in user mode) |
| **B. Custom connector** (Settings → Connectors) | The server is deployed at a public HTTPS URL (Azure Container Apps, Coolify) | None only (see [Option B](#option-b-custom-connector-public-https-deployments)) |

Use Option A unless you have a public deployment with no bearer token.

---

## 1. Start the server

```bash
cd servicenow-mcp
bun install
cp .env.example .env        # set SN_INSTANCE and credentials; see README "Configuration"
bun run dev                 # http://localhost:3000
```

Check that it's up and that the profile you want is served:

```bash
curl localhost:3000/health
# {"ok":true,...,"authMode":"service","readOnly":false,"profiles":{"dev":21}}
```

For the development toolkit, `.env` also needs `SN_READ_ONLY=false`, `SN_WRITE_TOOLS=development` and a **sub-production** instance; see [developer-toolset.md](developer-toolset.md#1-setup).

The server has to keep running while you use Claude Desktop. Claude Desktop doesn't start it for you.

---

## 2. Option A: local bridge (recommended)

Claude Desktop's config file launches local (stdio) MCP servers. [`mcp-remote`](https://www.npmjs.com/package/mcp-remote) is a small stdio-to-HTTP proxy that Claude Desktop launches and that forwards everything to this server.

### 2.1 Requirements

- **Bun** (already installed for this repo) or **Node.js 18+**. Claude Desktop launches the bridge with a minimal `PATH`, so the config below uses the **absolute path** to `bunx` or `npx`. Find yours with:

  ```bash
  which bunx    # e.g. /Users/<you>/.bun/bin/bunx
  which npx     # e.g. /opt/homebrew/bin/npx
  ```

  On Windows: `where bunx` or `where npx`.

### 2.2 Open the config file

In Claude Desktop: **Settings → Developer → Edit Config**. This opens (and creates, if needed) the file:

| OS | Path |
|---|---|
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |

### 2.3 Add the server

Add an entry under `mcpServers`. Keep any entries already there. The key (`servicenow-dev` below) is the name Claude Desktop shows.

**No `MCP_TOKEN` (local development):**

```json
{
  "mcpServers": {
    "servicenow-dev": {
      "command": "/Users/<you>/.bun/bin/bunx",
      "args": ["mcp-remote", "http://localhost:3000/mcp/dev"]
    }
  }
}
```

**With `MCP_TOKEN`** (service mode), or **a ServiceNow OAuth access token** (`SN_AUTH_MODE=user`): pass the header through an environment variable. Putting `Bearer <token>` directly in `args` breaks on Windows, because of the space.

```json
{
  "mcpServers": {
    "servicenow-dev": {
      "command": "/Users/<you>/.bun/bin/bunx",
      "args": ["mcp-remote", "http://localhost:3000/mcp/dev", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer <MCP_TOKEN or ServiceNow access token>" }
    }
  }
}
```

The config file then holds the token in plain text. Don't commit or share it. In user mode, ServiceNow access tokens expire (30 minutes by default), so user mode suits short sessions only; for day-to-day use, run the server in service mode against a sub-production instance.

**Using Node instead of Bun:** set `"command"` to the absolute path of `npx` and put `"-y"` first in `args`: `["-y", "mcp-remote", "http://localhost:3000/mcp/dev"]`.

**Several endpoints:** add one entry per profile, each with its own URL:

```json
{
  "mcpServers": {
    "servicenow-itsm": { "command": "/Users/<you>/.bun/bin/bunx", "args": ["mcp-remote", "http://localhost:3000/mcp/itsm"] },
    "servicenow-dev":  { "command": "/Users/<you>/.bun/bin/bunx", "args": ["mcp-remote", "http://localhost:3000/mcp/dev"] }
  }
}
```

**A server on another machine over plain HTTP** (not `localhost`): `mcp-remote` refuses non-HTTPS URLs unless you add `--allow-http` to `args`. Only do this on a trusted network.

### 2.4 Restart Claude Desktop

Fully quit Claude Desktop (**⌘Q** on macOS; on Windows, quit from the system tray icon) and open it again. Closing the window isn't enough: the config is read only at startup.

### 2.5 Check that it connected

1. In a chat, open the tools menu under the message box. `servicenow-dev` should be listed with its tools. The dev profile has 21 with writes on.
2. Ask: *"Use sn_dev_context to show my current ServiceNow scope and update set."*
3. The first time Claude calls a tool, Desktop asks for permission. Choose **Allow once** or **Always allow** per tool. Leave write tools (`sn_dev_save_artifact`, `sn_dev_complete_update_set`, …) on *Allow once* so you can review each change.

The first start can take 10–20 seconds while `bunx` downloads `mcp-remote` and the bridge checks the server for OAuth (this server has none, so it moves on and connects directly).

---

## 3. Option B: custom connector (public HTTPS deployments)

Claude Desktop can add a remote MCP server without any local process: **Settings → Connectors → Add custom connector**, then enter a name and the URL, e.g. `https://servicenow-mcp.example.com/mcp/itsm`. (On Team and Enterprise plans an owner adds the connector under organization settings first.)

Limitations with this server:

- **The URL must be reachable from the internet over HTTPS.** Anthropic's cloud connects to the server, not your computer, so `localhost` and private-network addresses don't work.
- **No bearer tokens.** Custom connectors authenticate with OAuth only and can't send a static `Authorization` header. This server doesn't serve OAuth discovery metadata, so it works as a custom connector only in service mode **without** `MCP_TOKEN`. In that setup anyone who knows the URL can use it as the integration user. Don't do that for anything beyond a throwaway demo instance.

For a deployed server that has `MCP_TOKEN` set or runs in user mode, use Option A with the public URL (`https://…/mcp/<profile>`) and the `--header` form.

---

## 4. Troubleshooting

| Symptom | Fix |
|---|---|
| The server doesn't appear in the tools menu | Check the JSON is valid (no trailing commas), then quit Claude Desktop fully and reopen it. |
| "Server disconnected" or a failed-to-start notice | Usually `command` isn't found: use the absolute path from `which bunx` / `which npx`. Read the log (below). |
| `ECONNREFUSED` in the log | The server isn't running, or it's on a different port. Run `curl localhost:3000/health`. |
| `401 Unauthorized` | `MCP_TOKEN` is set but no header was sent, or the token is wrong. In user mode the ServiceNow token may have expired. |
| `404` on the URL | That profile isn't served. Check `MCP_PROFILES` in `.env` and the `profiles` list in `/health`. |
| The dev tools are missing, or only 9 are listed | Writes are off: set `SN_READ_ONLY=false` and `SN_WRITE_TOOLS=development`, restart the server, then restart Claude Desktop. |
| A new tool (e.g. after `git pull`) doesn't show up | Restart the server, then restart Claude Desktop. It reads the tool list only when it connects. |

**Logs:**

| OS | Location |
|---|---|
| macOS | `~/Library/Logs/Claude/mcp-server-<name>.log` and `mcp.log` |
| Windows | `%APPDATA%\Claude\logs\` |

```bash
tail -f ~/Library/Logs/Claude/mcp-server-servicenow-dev.log
```

The server's own terminal also prints one audit line per tool call, with the user, tool, table and any `error_kind`.

**Test the bridge outside Claude Desktop:** `bunx mcp-remote http://localhost:3000/mcp/dev` should print `Proxy established successfully` within about 20 seconds. Press Ctrl+C to stop it. `bun run inspector` is another way to test the endpoint directly.
