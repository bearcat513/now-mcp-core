import { describe, expect, test } from "bun:test";
import { loadConfig, resolveBaseUrl } from "../src/config.ts";

const base = { SN_INSTANCE: "dev12345", SN_USER: "mcp", SN_PASSWORD: "pw" };

describe("resolveBaseUrl", () => {
  test("expands an instance name", () => {
    expect(resolveBaseUrl("dev12345")).toBe("https://dev12345.service-now.com");
  });
  test("accepts a URL and strips trailing slashes and paths", () => {
    expect(resolveBaseUrl("https://contoso.service-now.com/")).toBe("https://contoso.service-now.com");
  });
  test("rejects plain http and junk", () => {
    expect(() => resolveBaseUrl("http://contoso.service-now.com")).toThrow(/https/);
    expect(() => resolveBaseUrl("dev 123/../x")).toThrow();
  });
});

describe("loadConfig", () => {
  test("defaults: service mode, read-only, all tables, no writes, 120 calls/min, port 3000", () => {
    const c = loadConfig(base);
    expect(c.authMode).toBe("service");
    expect(c.readOnly).toBe(true);
    expect(c.allowedTables).toBeNull();
    expect(c.deniedTables).toBeNull();
    expect(c.writableTables).toBeNull();
    expect(c.deniedFields).toEqual([]);
    expect([...c.writeTools]).toEqual([]);
    expect(c.rateLimitPerMinute).toBe(120);
    expect(c.port).toBe(3000);
    expect(c.serviceAuthHeader).toBe(`Basic ${btoa("mcp:pw")}`);
    expect(c.serviceUser).toBe("mcp");
    expect(c.warnings).toEqual([expect.stringContaining("SN_ALLOWED_TABLES is not set")]);
  });

  test("requires SN_INSTANCE", () => {
    expect(() => loadConfig({ SN_USER: "a", SN_PASSWORD: "b" })).toThrow(/SN_INSTANCE/);
  });

  test("service mode requires credentials", () => {
    expect(() => loadConfig({ SN_INSTANCE: "dev1" })).toThrow(/SN_USER\/SN_PASSWORD or SN_TOKEN/);
  });

  test("SN_TOKEN takes precedence over basic auth", () => {
    const c = loadConfig({ ...base, SN_TOKEN: "abc" });
    expect(c.serviceAuthHeader).toBe("Bearer abc");
  });

  test("user mode needs no credentials and refuses MCP_TOKEN", () => {
    const c = loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user" });
    expect(c.serviceAuthHeader).toBeNull();
    expect(() => loadConfig({ SN_INSTANCE: "dev1", SN_AUTH_MODE: "user", MCP_TOKEN: "x" })).toThrow(/MCP_TOKEN/);
  });

  test("rejects an unknown auth mode", () => {
    expect(() => loadConfig({ ...base, SN_AUTH_MODE: "oauth" })).toThrow(/SN_AUTH_MODE/);
  });

  test("parses SN_READ_ONLY strictly", () => {
    expect(loadConfig({ ...base, SN_READ_ONLY: "false" }).readOnly).toBe(false);
    expect(loadConfig({ ...base, SN_READ_ONLY: "TRUE" }).readOnly).toBe(true);
    expect(() => loadConfig({ ...base, SN_READ_ONLY: "nope" })).toThrow(/SN_READ_ONLY/);
  });

  test("parses table lists with prefix patterns", () => {
    const c = loadConfig({ ...base, SN_ALLOWED_TABLES: " incident, KB_Knowledge ,cmdb_ci_*,", SN_DENIED_TABLES: "cmdb_ci_secret" });
    expect(c.allowedTables!.entries).toEqual(["incident", "kb_knowledge", "cmdb_ci_*"]);
    expect(c.allowedTables!.matches("cmdb_ci_linux_server")).toBe(true);
    expect(c.allowedTables!.matches("cmdb_rel_ci")).toBe(false);
    expect(c.deniedTables!.matches("cmdb_ci_secret")).toBe(true);
    expect(() => loadConfig({ ...base, SN_ALLOWED_TABLES: "inc*dent" })).toThrow(/SN_ALLOWED_TABLES/);
    expect(() => loadConfig({ ...base, SN_DENIED_TABLES: "sys_user;drop" })).toThrow(/SN_DENIED_TABLES/);
  });

  test("parses SN_DENIED_FIELDS", () => {
    const c = loadConfig({ ...base, SN_DENIED_FIELDS: "sys_user.mobile_phone, *.u_ssn, x_*.secret" });
    expect(c.deniedFields.map((r) => [r.source, r.field])).toEqual([
      ["sys_user.mobile_phone", "mobile_phone"],
      ["*.u_ssn", "u_ssn"],
      ["x_*.secret", "secret"],
    ]);
    expect(c.deniedFields[1]!.table.matches("anything")).toBe(true);
    expect(() => loadConfig({ ...base, SN_DENIED_FIELDS: "mobile_phone" })).toThrow(/SN_DENIED_FIELDS/);
  });

  test("write tools: generic by default when writes are on, chosen with SN_WRITE_TOOLS", () => {
    const on = loadConfig({ ...base, SN_READ_ONLY: "false" });
    expect([...on.writeTools]).toEqual(["generic"]);
    expect(on.warnings).toContainEqual(expect.stringContaining("SN_WRITABLE_TABLES is empty"));

    const some = loadConfig({ ...base, SN_READ_ONLY: "false", SN_WRITE_TOOLS: "comments, approvals" });
    expect([...some.writeTools]).toEqual(["comments", "approvals"]);

    const ignored = loadConfig({ ...base, SN_WRITE_TOOLS: "comments" });
    expect([...ignored.writeTools]).toEqual([]);
    expect(ignored.warnings).toContainEqual(expect.stringContaining("SN_WRITE_TOOLS is ignored"));

    expect(() => loadConfig({ ...base, SN_READ_ONLY: "false", SN_WRITE_TOOLS: "delete" })).toThrow(/SN_WRITE_TOOLS/);
  });

  test("warns about writable tables that can't be read", () => {
    const c = loadConfig({ ...base, SN_READ_ONLY: "false", SN_ALLOWED_TABLES: "incident", SN_WRITABLE_TABLES: "incident,problem" });
    expect(c.writableTables!.entries).toEqual(["incident", "problem"]);
    expect(c.warnings).toEqual([expect.stringContaining('"problem"')]);
  });

  test("validates PORT and MCP_RATE_LIMIT", () => {
    expect(loadConfig({ ...base, PORT: "8080" }).port).toBe(8080);
    expect(() => loadConfig({ ...base, PORT: "abc" })).toThrow(/PORT/);
    expect(loadConfig({ ...base, MCP_RATE_LIMIT: "0" }).rateLimitPerMinute).toBe(0);
    expect(() => loadConfig({ ...base, MCP_RATE_LIMIT: "-1" })).toThrow(/MCP_RATE_LIMIT/);
  });
});
