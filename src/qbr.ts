// Customer QBR: the period math, the data shape the deck is built from, and the talking points derived from it.

export interface Month {
  label: string;
  /** yyyy-mm-dd, inclusive. */
  start: string;
  /** yyyy-mm-dd, exclusive. */
  end: string;
}

export interface Quarter {
  year: number;
  q: 1 | 2 | 3 | 4;
  /** e.g. "Q4 2026" */
  label: string;
  /** yyyy-mm-dd, inclusive. */
  start: string;
  /** yyyy-mm-dd, exclusive. */
  end: string;
  months: Month[];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ymd = (y: number, m: number) => `${y + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-01`;

export function quarter(year: number, q: 1 | 2 | 3 | 4): Quarter {
  const first = (q - 1) * 3;
  return {
    year,
    q,
    label: `Q${q} ${year}`,
    start: ymd(year, first),
    end: ymd(year, first + 3),
    months: [0, 1, 2].map((i) => ({
      label: `${MONTHS[first + i]} ${year}`,
      start: ymd(year, first + i),
      end: ymd(year, first + i + 1),
    })),
  };
}

/** Parses "2026-Q4" (or "Q4 2026"); with no input, the quarter containing `now`. */
export function parseQuarter(input: string | undefined, now = new Date()): Quarter {
  if (!input) return quarter(now.getUTCFullYear(), (Math.floor(now.getUTCMonth() / 3) + 1) as 1 | 2 | 3 | 4);
  const m = /^(\d{4})-?Q([1-4])$/i.exec(input.trim()) ?? /^Q([1-4])[ -]?(\d{4})$/i.exec(input.trim());
  if (!m) throw new Error(`quarter "${input}" should look like 2026-Q4`);
  const [year, q] = /^\d{4}/.test(input.trim()) ? [m[1], m[2]] : [m[2], m[1]];
  return quarter(Number(year), Number(q) as 1 | 2 | 3 | 4);
}

export const previousQuarter = (p: Quarter) => (p.q === 1 ? quarter(p.year - 1, 4) : quarter(p.year, (p.q - 1) as 1 | 2 | 3));

/** True when `now` is before the quarter's end, so its numbers are quarter-to-date. */
export const inProgress = (p: Quarter, now = new Date()) => now < new Date(`${p.end}T00:00:00Z`);

export interface Slice {
  label: string;
  /** Raw value, used for ordering and colors (e.g. priority "1"). */
  value: string;
  count: number;
}

export interface OpenCase {
  number: string;
  short_description: string;
  priority: string;
  state: string;
  opened: string;
  age_days: number;
}

export interface QbrData {
  account: { sys_id: string; name: string; number: string; active_escalation: string };
  period: Quarter;
  previous: Quarter;
  /** The period hasn't ended yet. */
  toDate: boolean;
  generatedAt: Date;
  preparedBy?: string;
  opened: number;
  prevOpened: number;
  resolved: number;
  prevResolved: number;
  /** Cases open right now. */
  openNow: number;
  openByPriority: Slice[];
  openedByPriority: Slice[];
  openedByCategory: Slice[];
  months: Array<{ label: string; opened: number; resolved: number }>;
  /** Days from opened to resolved, for cases resolved in the period. */
  resolution: { median_days: number; avg_days: number; sample: number; capped: boolean } | null;
  /** SLAs started in each period, by outcome; null when task_sla can't be read. */
  sla: { met: number; breached: number; prevMet: number; prevBreached: number } | null;
  escalatedOpened: number;
  topOpen: OpenCase[];
  highlights: string[];
  nextSteps: string[];
  notes: string[];
}

export const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

/** "+23%" / "-5%" / "new" / "no change"; null when there's nothing to compare against. */
export function change(now: number, before: number): string | null {
  if (before === 0) return now === 0 ? null : "new";
  const d = Math.round(((now - before) / before) * 100);
  return d === 0 ? "no change" : `${d > 0 ? "+" : ""}${d}%`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : /(ch|sh|s)$/.test(word) ? "es" : "s"}`;

export const slaCompliance = (met: number, breached: number) => pct(met, met + breached);

/** High-priority open cases: priority 1 or 2. */
export const urgentOpen = (d: QbrData) =>
  d.openByPriority.filter((s) => s.value === "1" || s.value === "2").reduce((n, s) => n + s.count, 0);

/** Plain statements read off the numbers, for the summary slide and the model. */
export function observations(d: QbrData): string[] {
  const out: string[] = [];
  const prev = d.previous.label;
  const vol = change(d.opened, d.prevOpened);
  out.push(
    `${plural(d.opened, "case")} opened${d.toDate ? " so far" : ""}` +
      (vol && vol !== "new" ? ` (${vol} vs ${prev}, ${d.prevOpened})` : d.prevOpened === 0 ? ` (none in ${prev})` : ""),
  );
  const net = d.resolved - d.opened;
  out.push(
    `${plural(d.resolved, "case")} resolved; ` +
      (net === 0 ? "backlog held steady" : net > 0 ? `backlog reduced by ${net}` : `backlog grew by ${-net}`),
  );
  if (d.resolution) out.push(`Median time to resolve: ${days(d.resolution.median_days)}`);
  if (d.sla && d.sla.met + d.sla.breached > 0) {
    const now = slaCompliance(d.sla.met, d.sla.breached)!;
    const before = slaCompliance(d.sla.prevMet, d.sla.prevBreached);
    out.push(
      `SLA compliance ${now}%` +
        (before !== null ? ` (${before}% in ${prev})` : "") +
        (d.sla.breached ? `, ${plural(d.sla.breached, "breach")}` : ""),
    );
  }
  const urgent = urgentOpen(d);
  if (urgent) out.push(`${plural(urgent, "critical/high case")} still open`);
  if (d.escalatedOpened) out.push(`${plural(d.escalatedOpened, "case")} opened this quarter ${d.escalatedOpened === 1 ? "was" : "were"} escalated`);
  if (d.account.active_escalation) out.push(`Account has an active escalation: ${d.account.active_escalation}`);
  const top = d.openedByCategory[0];
  if (top && d.opened && top.count / d.opened >= 0.4) {
    out.push(`${Math.round((top.count / d.opened) * 100)}% of new cases were "${top.label}"`);
  }
  return out;
}

/** Suggested focus areas when the caller gave no next steps. */
export function suggestedNextSteps(d: QbrData): string[] {
  const out: string[] = [];
  const urgent = urgentOpen(d);
  if (urgent) out.push(`Agree a resolution plan for the ${plural(urgent, "open critical/high case")}`);
  if (d.sla?.breached) out.push(`Review the ${plural(d.sla.breached, "SLA breach")} and their root causes`);
  if (d.resolved < d.opened) out.push(`Reduce the backlog: intake outpaced resolution by ${d.opened - d.resolved}`);
  const oldest = d.topOpen.reduce((m, c) => Math.max(m, c.age_days), 0);
  if (oldest > 90) out.push(`Close out or re-plan cases open more than 90 days (oldest: ${oldest} days)`);
  const top = d.openedByCategory[0];
  if (top && d.opened >= 5) out.push(`Look for a recurring cause behind "${top.label}" cases (${top.count} this quarter)`);
  if (d.account.active_escalation) out.push("Confirm exit criteria for the active escalation");
  out.push(`Agree success measures and targets for ${nextLabel(d.period)}`);
  return out.slice(0, 6);
}

const nextLabel = (p: Quarter) => (p.q === 4 ? `Q1 ${p.year + 1}` : `Q${p.q + 1} ${p.year}`);

export function days(n: number): string {
  const hours = n * 24;
  if (hours < 1) return `${Math.round(hours * 60)} min`;
  if (n < 1) return `${Math.round(hours)} hr`;
  return `${Math.round(n * 10) / 10} days`;
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** ServiceNow raw date-times are UTC "yyyy-mm-dd hh:mm:ss". */
export const snDate = (v: string) => new Date(`${v.replace(" ", "T")}Z`);
