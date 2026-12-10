import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig } from "../src/config.ts";
import { makeClient } from "../src/servicenow.ts";
import { createServer } from "../src/tools/index.ts";
import { change, days, median, parseQuarter, previousQuarter, quarter } from "../src/qbr.ts";
import { PPTX_MIME } from "../src/qbr-deck.ts";
import { metadataRoutes, mockServiceNow, type Handler } from "./mock-servicenow.ts";

const ACCT = "86837a386f0331003b3c498f5d3ee4ca";

describe("quarters", () => {
  test("parses both spellings and defaults to the current quarter", () => {
    expect(parseQuarter("2026-Q4")).toMatchObject({ year: 2026, q: 4, start: "2026-10-01", end: "2027-01-01" });
    expect(parseQuarter("q1 2027")).toMatchObject({ year: 2027, q: 1, start: "2027-01-01", end: "2027-04-01" });
    expect(parseQuarter(undefined, new Date("2026-05-20T12:00:00Z")).label).toBe("Q2 2026");
    expect(() => parseQuarter("2026-Q5")).toThrow();
  });

  test("months and previous quarter wrap across years", () => {
    expect(quarter(2026, 4).months.map((m) => [m.label, m.start, m.end])).toEqual([
      ["Oct 2026", "2026-10-01", "2026-11-01"],
      ["Nov 2026", "2026-11-01", "2026-12-01"],
      ["Dec 2026", "2026-12-01", "2027-01-01"],
    ]);
    expect(previousQuarter(quarter(2027, 1)).label).toBe("Q4 2026");
  });

  test("formatting helpers", () => {
    expect(change(12, 10)).toBe("+20%");
    expect(change(5, 0)).toBe("new");
    expect(change(0, 0)).toBeNull();
    expect(days(0.5 / 24)).toBe("30 min");
    expect(days(0.25)).toBe("6 hr");
    expect(days(2.345)).toBe("2.3 days");
    expect(median([5, 1, 3, 2])).toBe(2.5);
  });
});

const account = (name: string, number: string, sys_id = ACCT) => ({
  sys_id: { value: sys_id, display_value: sys_id },
  name: { value: name, display_value: name },
  number: { value: number, display_value: number },
  active_escalation: { value: "", display_value: "" },
});

const accountHandler: Handler = ({ params }) => {
  const q = params.sysparm_query ?? "";
  if (q.startsWith("name=Boxeo^") || q.startsWith("number=ACCT0000001^")) return { body: { result: [account("Boxeo", "ACCT0000001")] } };
  if (q.startsWith("nameLIKEAcme")) {
    return { body: { result: [account("Acme East", "ACCT0000002", "a".repeat(32)), account("Acme West", "ACCT0000003", "b".repeat(32))] } };
  }
  return { body: { result: [] } };
};

const group = (field: string, value: string, display_value: string, count: number) => ({
  stats: { count: String(count) },
  groupby_fields: [{ field, value, display_value }],
});

const caseStats: Handler = ({ params }) => {
  const q = params.sysparm_query ?? "";
  if (params.sysparm_group_by === "priority") {
    return { body: { result: [group("priority", "3", "3 - Moderate", 4), group("priority", "1", "1 - Critical", 2)] } };
  }
  if (params.sysparm_group_by === "category") {
    return { body: { result: [group("category", "1", "Issue", 2), group("category", "2", "Question", 4)] } };
  }
  const count = q.includes("escalation>0") ? 1 : q.includes("resolved_at") ? 3 : 5;
  return { body: { result: { stats: { count: String(count) } } } };
};

const caseRows: Handler = ({ params }) => {
  if (params.sysparm_fields === "opened_at,resolved_at,closed_at") {
    return {
      body: {
        result: [
          { opened_at: "2026-10-01 00:00:00", resolved_at: "2026-10-02 00:00:00", closed_at: "" },
          { opened_at: "2026-10-01 00:00:00", resolved_at: "", closed_at: "2026-10-04 00:00:00" },
        ],
      },
    };
  }
  const v = (s: string) => ({ value: s, display_value: s });
  return {
    body: {
      result: [
        { number: v("CS0000001"), short_description: v("Router down <&>"), priority: v("1 - Critical"), state: v("New"), opened_at: v("2026-01-01 00:00:00") },
      ],
    },
  };
};

const slaStats: Handler = () => ({
  body: { result: [group("has_breached", "true", "true", 1), group("has_breached", "false", "false", 3)] },
});

async function connect(routes: Record<string, unknown>, env: Record<string, string> = {}) {
  const mock = mockServiceNow({
    ...metadataRoutes,
    "/api/now/table/customer_account": accountHandler,
    "/api/now/stats/sn_customerservice_case": caseStats,
    "/api/now/table/sn_customerservice_case": caseRows,
    "/api/now/stats/task_sla": slaStats,
    ...routes,
  });
  const config = loadConfig({ SN_INSTANCE: "dev1", SN_USER: "u", SN_PASSWORD: "p", ...env });
  const server = createServer(makeClient(config.baseUrl, "Bearer t", mock.fetch, { sleep: async () => {} }), config);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "sn_customer_qbr", arguments: args })) as any;
  const tools = async () => (await client.listTools()).tools.map((t) => t.name);
  return { call, tools, calls: mock.calls };
}

describe("sn_customer_qbr", () => {
  test("is registered only when cases and accounts are allowed", async () => {
    expect(await (await connect({})).tools()).toContain("sn_customer_qbr");
    expect(await (await connect({}, { SN_ALLOWED_TABLES: "incident" })).tools()).not.toContain("sn_customer_qbr");
    expect(await (await connect({}, { SN_ALLOWED_TABLES: "sn_customerservice_case,customer_account" })).tools()).toContain(
      "sn_customer_qbr",
    );
  });

  test("returns a summary and a .pptx", async () => {
    const { call, calls } = await connect({});
    const res = await call({ account: "Boxeo", quarter: "2026-Q4", next_steps: ["Weekly check-in"] });
    expect(res.isError).toBeFalsy();

    const summary = JSON.parse(res.content[0].text);
    expect(summary.file_name).toBe("QBR-Boxeo-2026-Q4.pptx");
    expect(summary.account.number).toBe("ACCT0000001");
    expect(summary.period).toMatchObject({ quarter: "Q4 2026", compared_with: "Q3 2026" });
    expect(summary.metrics).toMatchObject({ opened: 5, resolved: 3, open_now: 6, escalated_opened: 1 });
    expect(summary.metrics.resolution_days).toEqual({ median: 2, average: 2, cases: 2 });
    expect(summary.metrics.sla).toEqual({ met: 3, breached: 1, prevMet: 3, prevBreached: 1 });
    expect(summary.talking_points.length).toBeGreaterThan(0);

    const file = res.content[1].resource;
    expect(file.mimeType).toBe(PPTX_MIME);
    const bytes = Buffer.from(file.blob, "base64");
    expect(bytes.subarray(0, 2).toString()).toBe("PK"); // a zip, as .pptx files are
    expect(bytes.length).toBe(summary.size_bytes);

    const queries = calls.map((c) => c.params.sysparm_query ?? "");
    expect(queries.some((q) => q.includes("opened_at>=javascript:gs.dateGenerate('2026-10-01','00:00:00')"))).toBe(true);
    // Resolved cases stay active in CSM, so the backlog leaves them out.
    expect(queries.filter((q) => q.includes("active=true")).every((q) => q.includes("state!=6"))).toBe(true);
    expect(queries.some((q) => q.startsWith(`task.ref_sn_customerservice_case.account=${ACCT}`))).toBe(true);
  });

  test("ambiguous and unknown accounts are input errors", async () => {
    const { call } = await connect({});
    const amb = await call({ account: "Acme" });
    expect(amb.isError).toBe(true);
    expect(amb.content[0].text).toContain("ACCT0000002");
    const none = await call({ account: "Nobody" });
    expect(none.isError).toBe(true);
    expect(none.content[0].text).toContain("No customer account");
  });

  test("leaves SLA out when task_sla is refused or not allowed", async () => {
    const refused = await connect({ "/api/now/stats/task_sla": () => ({ status: 403, body: { error: { message: "denied" } } }) });
    const a = JSON.parse((await refused.call({ account: "ACCT0000001", quarter: "2026-Q3" })).content[0].text);
    expect(a.metrics.sla).toBeNull();
    expect(a.notes.join(" ")).toContain("403");

    const restricted = await connect({}, { SN_ALLOWED_TABLES: "sn_customerservice_case,customer_account" });
    const b = JSON.parse((await restricted.call({ account: "Boxeo", quarter: "2026-Q3" })).content[0].text);
    expect(b.metrics.sla).toBeNull();
    expect(restricted.calls.some((c) => c.path.includes("task_sla"))).toBe(false);
  });

  test("rejects future quarters and query metacharacters", async () => {
    const { call } = await connect({});
    expect((await call({ account: "Boxeo", quarter: "2099-Q1" })).isError).toBe(true);
    expect((await call({ account: "Boxeo^active=true" })).isError).toBe(true);
  });
});
