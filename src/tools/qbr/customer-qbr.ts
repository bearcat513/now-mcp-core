import { z } from "zod";
import { searchText, ToolInputError } from "../../helpers.ts";
import { ServiceNowError } from "../../servicenow.ts";
import {
  inProgress,
  median,
  observations,
  parseQuarter,
  previousQuarter,
  snDate,
  type OpenCase,
  type QbrData,
  type Quarter,
  type Slice,
} from "../../qbr.ts";
import { buildQbrDeck, fileNameFor, PPTX_MIME, SLIDE_TITLES } from "../../qbr-deck.ts";
import { RawToolResult, READ, type RegisterTool, type ToolContext } from "../shared.ts";

export const CASE_TABLE = "sn_customerservice_case";
export const ACCOUNT_TABLE = "customer_account";
export const SLA_TABLE = "task_sla";

/** Fields of the case table this tool reads or filters on; checked against SN_DENIED_FIELDS. */
const CASE_FIELDS = [
  "account",
  "active",
  "opened_at",
  "resolved_at",
  "closed_at",
  "priority",
  "category",
  "escalation",
  "number",
  "short_description",
  "state",
];
const TOP_OPEN = 8;
/** Resolved cases stay active until closed, so "open" also excludes the Resolved state (6). */
const OPEN = "active=true^state!=6";
const RESOLUTION_SAMPLE = 1000;

const at = (date: string) => `javascript:gs.dateGenerate('${date}','00:00:00')`;
const between = (field: string, start: string, end: string) => `${field}>=${at(start)}^${field}<${at(end)}`;

/** Cases resolved in a window: by resolved_at, or closed_at when a case skipped the resolved state. */
const resolvedIn = (acct: string, start: string, end: string) =>
  `${acct}^${between("resolved_at", start, end)}^NQ${acct}^resolved_atISEMPTY^${between("closed_at", start, end)}`;

export const registerCustomerQbr: RegisterTool = (ctx) => {
  ctx.tool(
    "sn_customer_qbr",
    {
      title: "Generate a customer QBR deck",
      description:
        "Build a quarterly business review PowerPoint (.pptx) for one customer account from its customer service cases: " +
        "volume trend, priority and category mix, SLA compliance, resolution time, open backlog and next steps, compared " +
        "with the previous quarter. Returns a JSON summary (metrics and talking points) and the .pptx file as an embedded " +
        "resource. Pass highlights / next_steps from the account team to put them on the slides; otherwise they are derived " +
        "from the data. Show the summary to the user and say the deck is attached.",
      inputSchema: {
        account: z
          .string()
          .min(2)
          .max(80)
          .describe("Customer account name (exact or partial), number (ACCT0000001) or sys_id"),
        quarter: z
          .string()
          .regex(/^(\d{4}-?Q[1-4]|Q[1-4][ -]?\d{4})$/i, "a quarter like 2026-Q4")
          .optional()
          .describe("Quarter to review, e.g. 2026-Q3. Defaults to the current quarter (to date)."),
        highlights: z
          .array(z.string().min(1).max(200))
          .max(6)
          .optional()
          .describe("Wins or talking points for the summary slide, replacing the generated ones"),
        next_steps: z
          .array(z.string().min(1).max(200))
          .max(8)
          .optional()
          .describe("Agreed next steps for the closing slide, replacing the suggested ones"),
        prepared_by: z.string().max(80).optional().describe("Name shown on the title slide"),
      },
      annotations: READ,
    },
    async ({ account, quarter, highlights, next_steps, prepared_by }, call) => {
      const now = new Date();
      let period: Quarter;
      try {
        period = parseQuarter(quarter, now);
      } catch (err) {
        throw new ToolInputError((err as Error).message);
      }
      if (new Date(`${period.start}T00:00:00Z`) > now) throw new ToolInputError(`${period.label} hasn't started yet.`);

      const acct = await findAccount(ctx, account);
      call.audit({ sys_id: acct.sys_id });
      const data = await gatherQbrData(ctx, acct, period, now);
      data.preparedBy = prepared_by?.trim() || undefined;
      data.highlights = highlights ?? [];
      data.nextSteps = next_steps ?? [];

      const bytes = await buildQbrDeck(data);
      const fileName = fileNameFor(data);
      const summary = {
        file_name: fileName,
        size_bytes: bytes.length,
        account: { name: acct.name, number: acct.number, sys_id: acct.sys_id },
        period: { quarter: period.label, start: period.start, end: period.end, to_date: data.toDate, compared_with: data.previous.label },
        slides: SLIDE_TITLES,
        metrics: {
          opened: data.opened,
          opened_previous: data.prevOpened,
          resolved: data.resolved,
          resolved_previous: data.prevResolved,
          open_now: data.openNow,
          resolution_days: data.resolution && {
            median: round1(data.resolution.median_days),
            average: round1(data.resolution.avg_days),
            cases: data.resolution.sample,
          },
          sla: data.sla,
          escalated_opened: data.escalatedOpened,
          active_escalation: data.account.active_escalation || null,
        },
        talking_points: observations(data),
        notes: data.notes,
      };

      return new RawToolResult({
        content: [
          { type: "text", text: JSON.stringify(summary) },
          {
            type: "resource",
            resource: {
              uri: `servicenow-mcp://qbr/${encodeURIComponent(fileName)}`,
              mimeType: PPTX_MIME,
              blob: Buffer.from(bytes).toString("base64"),
            },
          },
        ],
      });
    },
  );
};

const round1 = (n: number) => Math.round(n * 10) / 10;

type Account = QbrData["account"];

/** Finds the account by sys_id, number, exact name, then partial name. Ambiguous names are an input error. */
async function findAccount({ sn, policy }: ToolContext, input: string): Promise<Account> {
  policy.assertRead(ACCOUNT_TABLE);
  await policy.assertFields(ACCOUNT_TABLE, ["name", "number", "active_escalation"]);
  const value = input.trim();
  const lookup = async (query: string, limit: number) => {
    const rows: Array<Record<string, any>> = await sn(`/api/now/table/${ACCOUNT_TABLE}`, {
      params: {
        sysparm_query: `${query}^ORDERBYname`,
        sysparm_fields: "sys_id,name,number,active_escalation",
        sysparm_display_value: "all",
        sysparm_limit: limit,
      },
    });
    return rows.map((r) => ({
      sys_id: String(r.sys_id?.value ?? r.sys_id ?? ""),
      name: String(r.name?.display_value ?? r.name ?? ""),
      number: String(r.number?.display_value ?? r.number ?? ""),
      active_escalation: String(r.active_escalation?.display_value ?? ""),
    }));
  };

  let rows: Account[];
  if (/^[0-9a-f]{32}$/.test(value)) rows = await lookup(`sys_id=${value}`, 1);
  else if (/^ACCT\d+$/i.test(value)) rows = await lookup(`number=${value.toUpperCase()}`, 1);
  else {
    const name = searchText.safeParse(value);
    if (!name.success) throw new ToolInputError("account must not contain ^, = or newlines.");
    rows = await lookup(`name=${value}`, 2);
    if (!rows.length) rows = await lookup(`nameLIKE${value}`, 6);
  }
  if (!rows.length) throw new ToolInputError(`No customer account matches "${value}" (or the user can't see it).`);
  if (rows.length > 1) {
    const list = rows.map((r) => `${r.name} (${r.number || r.sys_id})`).join(", ");
    throw new ToolInputError(`"${value}" matches more than one account: ${list}. Pass the account number instead.`);
  }
  return rows[0]!;
}

export async function gatherQbrData(ctx: ToolContext, account: Account, period: Quarter, now: Date): Promise<QbrData> {
  const { sn, policy } = ctx;
  policy.assertRead(CASE_TABLE);
  await policy.assertFields(CASE_TABLE, CASE_FIELDS);

  const prev = previousQuarter(period);
  const acct = `account=${account.sys_id}`;
  const notes: string[] = [];

  const stats = async (table: string, query: string, groupBy?: string): Promise<{ count: number; groups: Slice[] }> => {
    const result: any = await sn(`/api/now/stats/${table}`, {
      params: { sysparm_count: true, sysparm_query: query, sysparm_group_by: groupBy, sysparm_display_value: "all" },
    });
    if (!groupBy) return { count: Number(result?.stats?.count ?? 0), groups: [] };
    const groups = (Array.isArray(result) ? result : []).map((g: any) => {
      const f = g?.groupby_fields?.[0] ?? {};
      return { value: String(f.value ?? ""), label: String(f.display_value || f.value || "(empty)"), count: Number(g?.stats?.count ?? 0) };
    });
    return { count: groups.reduce((n: number, g: Slice) => n + g.count, 0), groups };
  };
  const count = async (query: string) => (await stats(CASE_TABLE, query)).count;
  const byPriority = (groups: Slice[]) => [...groups].sort((a, b) => (a.value || "9").localeCompare(b.value || "9"));
  const byCount = (groups: Slice[]) => [...groups].sort((a, b) => b.count - a.count);

  const [opened, prevOpened, resolved, prevResolved, openNow, openedMix, openedCats, escalatedOpened, months, resolution, topOpen, sla] =
    await Promise.all([
      count(`${acct}^${between("opened_at", period.start, period.end)}`),
      count(`${acct}^${between("opened_at", prev.start, prev.end)}`),
      count(resolvedIn(acct, period.start, period.end)),
      count(resolvedIn(acct, prev.start, prev.end)),
      stats(CASE_TABLE, `${acct}^${OPEN}`, "priority"),
      stats(CASE_TABLE, `${acct}^${between("opened_at", period.start, period.end)}`, "priority"),
      stats(CASE_TABLE, `${acct}^${between("opened_at", period.start, period.end)}`, "category"),
      count(`${acct}^${between("opened_at", period.start, period.end)}^escalation>0`),
      Promise.all(
        period.months.map(async (m) => ({
          label: m.label.slice(0, 3),
          opened: await count(`${acct}^${between("opened_at", m.start, m.end)}`),
          resolved: await count(resolvedIn(acct, m.start, m.end)),
        })),
      ),
      resolutionTimes(ctx, acct, period),
      topOpenCases(ctx, acct, now),
      slaOutcomes(ctx, account.sys_id, period, prev, notes),
    ]);

  if (resolution?.capped) notes.push(`Resolution time is based on the first ${RESOLUTION_SAMPLE} cases resolved in the period.`);

  return {
    account,
    period,
    previous: prev,
    toDate: inProgress(period, now),
    generatedAt: now,
    opened,
    prevOpened,
    resolved,
    prevResolved,
    openNow: openNow.count,
    openByPriority: byPriority(openNow.groups),
    openedByPriority: byPriority(openedMix.groups),
    openedByCategory: byCount(openedCats.groups),
    months,
    resolution,
    sla,
    escalatedOpened,
    topOpen,
    highlights: [],
    nextSteps: [],
    notes,
  };
}

async function resolutionTimes({ sn }: ToolContext, acct: string, period: Quarter): Promise<QbrData["resolution"]> {
  const rows: Array<Record<string, string>> = await sn(`/api/now/table/${CASE_TABLE}`, {
    params: {
      sysparm_query: resolvedIn(acct, period.start, period.end),
      sysparm_fields: "opened_at,resolved_at,closed_at",
      sysparm_display_value: "false",
      sysparm_exclude_reference_link: true,
      sysparm_limit: RESOLUTION_SAMPLE,
    },
  });
  const durations = rows
    .map((r) => {
      const end = r.resolved_at || r.closed_at;
      if (!r.opened_at || !end) return NaN;
      return (snDate(end).getTime() - snDate(r.opened_at).getTime()) / 86_400_000;
    })
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (!durations.length) return null;
  return {
    median_days: median(durations),
    avg_days: durations.reduce((a, b) => a + b, 0) / durations.length,
    sample: durations.length,
    capped: rows.length >= RESOLUTION_SAMPLE,
  };
}

async function topOpenCases({ sn }: ToolContext, acct: string, now: Date): Promise<OpenCase[]> {
  const rows: Array<Record<string, { value: string; display_value: string }>> = await sn(`/api/now/table/${CASE_TABLE}`, {
    params: {
      sysparm_query: `${acct}^${OPEN}^ORDERBYpriority^ORDERBYopened_at`,
      sysparm_fields: "number,short_description,priority,state,opened_at",
      sysparm_display_value: "all",
      sysparm_exclude_reference_link: true,
      sysparm_limit: TOP_OPEN,
    },
  });
  return rows.map((r) => {
    const opened = r.opened_at?.value ?? "";
    return {
      number: r.number?.display_value ?? "",
      short_description: r.short_description?.display_value ?? "",
      priority: r.priority?.display_value ?? "",
      state: r.state?.display_value ?? "",
      opened: r.opened_at?.display_value ?? "",
      age_days: opened ? Math.max(0, Math.floor((now.getTime() - snDate(opened).getTime()) / 86_400_000)) : 0,
    };
  });
}

/** SLA outcomes for the account's cases; null (with a note) when task_sla isn't allowed or readable. */
async function slaOutcomes(
  { sn, policy }: ToolContext,
  accountId: string,
  period: Quarter,
  prev: Quarter,
  notes: string[],
): Promise<QbrData["sla"]> {
  if (!policy.canRead(SLA_TABLE)) {
    notes.push("SLA figures are omitted: task_sla is not in the allowed tables.");
    return null;
  }
  const outcome = async (q: Quarter) => {
    const result: any = await sn(`/api/now/stats/${SLA_TABLE}`, {
      params: {
        sysparm_count: true,
        sysparm_query: `task.ref_${CASE_TABLE}.account=${accountId}^${between("start_time", q.start, q.end)}`,
        sysparm_group_by: "has_breached",
        sysparm_display_value: "false",
      },
    });
    let met = 0;
    let breached = 0;
    for (const g of Array.isArray(result) ? result : []) {
      const n = Number(g?.stats?.count ?? 0);
      if (g?.groupby_fields?.[0]?.value === "true") breached += n;
      else met += n;
    }
    return { met, breached };
  };
  try {
    const [now, before] = await Promise.all([outcome(period), outcome(prev)]);
    return { met: now.met, breached: now.breached, prevMet: before.met, prevBreached: before.breached };
  } catch (err) {
    if (err instanceof ServiceNowError && [400, 403].includes(err.status)) {
      notes.push(`SLA figures are omitted: ServiceNow refused the task_sla query (${err.status}).`);
      return null;
    }
    throw err;
  }
}
