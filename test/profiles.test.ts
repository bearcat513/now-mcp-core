import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp } from "../src/app.ts";
import type { ToolCallEvent } from "../src/audit.ts";
import { loadConfig } from "../src/config.ts";
import { applyProfile, MAX_TOOLS_PER_PROFILE, PROFILE_NAMES, PROFILES, type ProfileName } from "../src/profiles.ts";
import { makeClient } from "../src/servicenow.ts";
import { createServer, SERVER_INSTRUCTIONS, toolNames } from "../src/tools/index.ts";
import { mockServiceNow } from "./mock-servicenow.ts";

const base = { SN_INSTANCE: "dev1", SN_USER: "u", SN_PASSWORD: "p" };
/** Every write group on and every table readable and writable: the most tools each profile can ever have. */
const everything = loadConfig({
  ...base,
  SN_READ_ONLY: "false",
  SN_WRITE_TOOLS: "generic,comments,approvals,development",
  SN_WRITABLE_TABLES: "*",
});

describe("profile definitions", () => {
  const allTools = new Set(PROFILE_NAMES.flatMap((p) => toolNames(everything, p)));

  test.each(PROFILE_NAMES)(`%s has at most ${MAX_TOOLS_PER_PROFILE} tools with everything enabled`, (name) => {
    expect(toolNames(everything, name).length).toBeLessThanOrEqual(MAX_TOOLS_PER_PROFILE);
  });

  test.each(PROFILE_NAMES)("%s only names tools that exist", (name) => {
    for (const tool of PROFILES[name].tools ?? []) expect(allTools).toContain(tool);
  });

  test.each(PROFILE_NAMES)("%s registers every tool it names when everything is enabled", (name) => {
    const tools = PROFILES[name].tools;
    if (tools) expect(toolNames(everything, name).sort()).toEqual([...tools].sort());
  });

  test("the default profile has every tool except opt-in toolkits", () => {
    expect(toolNames(everything, "default").sort()).toEqual([...allTools].filter((t) => !t.startsWith("sn_dev_")).sort());
  });

  test("only the dev profile serves the development toolkit", () => {
    for (const name of PROFILE_NAMES) {
      const dev = toolNames(everything, name).filter((t) => t.startsWith("sn_dev_"));
      expect(dev.length > 0).toBe(name === "dev");
    }
  });
});

describe("applyProfile only narrows the env config", () => {
  const access = (env: Record<string, string>, name: ProfileName) => {
    const c = loadConfig({ ...base, ...env });
    return applyProfile(c, PROFILES[name]);
  };

  test("allowlist is the intersection of env and profile", () => {
    const a = access({ SN_ALLOWED_TABLES: "incident,sn_customerservice_case,cmdb_ci_*" }, "itsm");
    expect(a.allowedTables!.matches("incident")).toBe(true);
    expect(a.allowedTables!.matches("change_request")).toBe(false); // profile yes, env no
    expect(a.allowedTables!.matches("sn_customerservice_case")).toBe(false); // env yes, profile no
  });

  test("with no env allowlist the profile's own list applies", () => {
    const a = access({}, "cmdb");
    expect(a.allowedTables!.matches("cmdb_ci_linux_server")).toBe(true);
    expect(a.allowedTables!.matches("incident")).toBe(false);
    expect(a.deniedTables!.matches("cmdb_ci_appl_secret")).toBe(true);
  });

  test("denied tables and fields add to the env ones", () => {
    const a = access({ SN_DENIED_TABLES: "cmdb_ci_vault", SN_DENIED_FIELDS: "*.u_ssn" }, "cmdb");
    expect(a.deniedTables!.matches("cmdb_ci_vault")).toBe(true);
    expect(a.deniedTables!.matches("cmdb_ci_appl_secret")).toBe(true);
    expect(a.deniedFields.map((r) => r.source)).toEqual(["*.u_ssn"]);
  });

  test("writable tables and write groups are intersected; read-only stays read-only", () => {
    const writes = { SN_READ_ONLY: "false", SN_WRITE_TOOLS: "generic,approvals", SN_WRITABLE_TABLES: "incident,sn_customerservice_case" };
    const itsm = access(writes, "itsm");
    expect(itsm.writableTables!.entries).toEqual(["incident"]);
    expect([...itsm.writeTools]).toEqual(["generic"]); // approvals isn't an itsm group, comments isn't on in env
    expect(access(writes, "cmdb").writeTools.size).toBe(0);
    expect(access({ ...writes, SN_WRITABLE_TABLES: "problem_x" }, "csm").writableTables).toBeNull();
    expect(access({ SN_WRITABLE_TABLES: "incident" }, "itsm").writeTools.size).toBe(0);
  });
});

describe("profile servers", () => {
  async function connect(profile: ProfileName, env: Record<string, string> = {}) {
    const mock = mockServiceNow({});
    const config = loadConfig({ ...base, ...env });
    const server = createServer(makeClient(config.baseUrl, "Bearer t", mock.fetch, { sleep: async () => {} }), config, {
      profile,
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return { client, mock };
  }

  test("a profile lists only its tools and sends its own instructions", async () => {
    const { client } = await connect("cmdb");
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...PROFILES.cmdb.tools!].sort());
    expect(client.getInstructions()).toBe(PROFILES.cmdb.instructions);
  });

  test("the default profile keeps the generic instructions", async () => {
    const { client } = await connect("default");
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
  });

  test("a profile's table limits apply at call time", async () => {
    const { client, mock } = await connect("itsm");
    const res: any = await client.callTool({ name: "sn_query", arguments: { table: "sn_customerservice_case" } });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Table "sn_customerservice_case" is not allowed');
    expect(mock.calls).toHaveLength(0);
  });
});

describe("HTTP routing", () => {
  const listTools = (path: string) =>
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

  function setup(env: Record<string, string> = {}) {
    const mock = mockServiceNow({ "/api/now/table/sys_user": [{ user_name: "abel.tuter" }] });
    const events: ToolCallEvent[] = [];
    const app = createApp(loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user", ...env }), {
      fetch: mock.fetch,
      log: (e) => events.push(e),
      client: { sleep: async () => {} },
    });
    return { app, events };
  }

  const names = async (res: Response) => ((await res.json()) as any).result.tools.map((t: any) => t.name).sort();

  test("/mcp serves the default profile and /mcp/<name> a named one", async () => {
    const { app } = setup();
    expect(await names(await app.request(listTools("/mcp")))).toEqual(toolNames(loadConfig({ ...base })).sort());
    expect(await names(await app.request(listTools("/mcp/itsm")))).toEqual(
      toolNames(loadConfig({ ...base }), "itsm").sort(),
    );
    expect(await names(await app.request(listTools("/mcp/esc")))).toContain("sn_my_approvals");
  });

  test("unknown profiles and deeper paths are 404", async () => {
    const { app } = setup();
    expect((await app.request(listTools("/mcp/nope"))).status).toBe(404);
    expect((await app.request(listTools("/mcp/itsm/x"))).status).toBe(404);
    expect((await app.request(listTools("/mcp/itsm/"))).status).toBe(404);
  });

  test("MCP_PROFILES limits which profiles are served, the default one included", async () => {
    const { app } = setup({ MCP_PROFILES: "itsm" });
    expect((await app.request(listTools("/mcp/itsm"))).status).toBe(200);
    expect((await app.request(listTools("/mcp/csm"))).status).toBe(404);
    expect((await app.request(listTools("/mcp"))).status).toBe(404);
    expect(((await (await app.request("/health")).json()) as any).profiles).toEqual({ itsm: 8 });
  });

  test("unknown profiles are refused before authentication", async () => {
    const { app } = setup();
    const res = await app.request(new Request("http://localhost/mcp/nope", { method: "POST" }));
    expect(res.status).toBe(404);
  });

  test("the audit line names the profile", async () => {
    const { app, events } = setup();
    const req = new Request("http://localhost/mcp/csm", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer tok" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sn_whoami", arguments: {} } }),
    });
    expect((await app.request(req)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect(events[0]).toMatchObject({ profile: "csm", tool: "sn_whoami" });
  });
});

describe("MCP_PROFILES config", () => {
  test("defaults to every profile", () => {
    expect(loadConfig(base).profiles).toEqual(PROFILE_NAMES);
  });

  test("rejects unknown profiles", () => {
    expect(() => loadConfig({ ...base, MCP_PROFILES: "itsm,hr" })).toThrow('"hr" is not one of');
  });

  test("warns when a chosen profile's writable tables aren't in SN_WRITABLE_TABLES", () => {
    const c = loadConfig({ ...base, MCP_PROFILES: "csm,itsm", SN_ALLOWED_TABLES: "*", SN_READ_ONLY: "false", SN_WRITABLE_TABLES: "incident" });
    expect(c.warnings).toEqual([expect.stringContaining('Profile "csm"')]);
  });
});
