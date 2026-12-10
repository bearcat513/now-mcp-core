import PptxGenJS from "pptxgenjs";
import { change, days, observations, slaCompliance, suggestedNextSteps, urgentOpen, type QbrData, type Slice } from "./qbr.ts";

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const C = {
  ink: "1B2230",
  muted: "5D6676",
  faint: "8A93A3",
  line: "E3E6EC",
  panel: "F5F6F9",
  accent: "3A5A8C",
  good: "2E9E6B",
  watch: "D99A1E",
  risk: "D1495B",
  white: "FFFFFF",
};
const PRIORITY: Record<string, string> = { "1": "B3261E", "2": "E2683C", "3": "F0B44C", "4": "C9D1DC", "5": "DDE2EA" };
const FONT = "Calibri";
const W = 13.333;
const MX = 0.6; // side margin

type Slide = PptxGenJS.Slide;

/** Drops control characters that would make the slide XML invalid. */
const clean = (s: unknown, max = 500) => {
  const t = String(s ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export function fileNameFor(d: QbrData) {
  const slug = clean(d.account.name).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "account";
  return `QBR-${slug}-${d.period.year}-Q${d.period.q}.pptx`;
}

const periodTitle = (d: QbrData) => `${d.period.label}${d.toDate ? " (to date)" : ""}`;

/** Builds the deck and returns the .pptx bytes. */
export async function buildQbrDeck(d: QbrData): Promise<Uint8Array> {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.title = `${clean(d.account.name)} — ${d.period.label} Business Review`;
  pptx.company = clean(d.account.name);
  if (d.preparedBy) pptx.author = clean(d.preparedBy, 80);
  pptx.theme = { headFontFace: FONT, bodyFontFace: FONT };

  pptx.defineSlideMaster({
    title: "CONTENT",
    background: { color: C.white },
    objects: [
      { line: { x: MX, y: 7.0, w: W - 2 * MX, h: 0, line: { color: C.line, width: 0.75 } } },
      {
        text: {
          text: `${clean(d.account.name, 60)} · ${d.period.label} Business Review`,
          options: { x: MX, y: 7.05, w: 8, h: 0.3, fontFace: FONT, fontSize: 9, color: C.faint },
        },
      },
    ],
    slideNumber: { x: W - MX - 0.6, y: 7.05, w: 0.6, h: 0.3, fontFace: FONT, fontSize: 9, color: C.faint, align: "right" },
  });

  titleSlide(pptx, d);
  summarySlide(pptx, d);
  volumeSlide(pptx, d);
  mixSlide(pptx, d);
  serviceSlide(pptx, d);
  backlogSlide(pptx, d);
  nextStepsSlide(pptx, d);
  notesSlide(pptx, d);

  return (await pptx.write({ outputType: "uint8array" })) as Uint8Array;
}

export const SLIDE_TITLES = [
  "Title",
  "Executive summary",
  "Case volume",
  "Case mix",
  "Service levels",
  "Open backlog",
  "Next steps",
  "Data notes",
];

// ---------------------------------------------------------------------------
// Building blocks

function contentSlide(pptx: PptxGenJS, title: string, subtitle?: string): Slide {
  const s = pptx.addSlide({ masterName: "CONTENT" });
  s.addText(title, { x: MX, y: 0.4, w: W - 2 * MX, h: 0.6, fontFace: FONT, fontSize: 28, bold: true, color: C.ink, margin: 0 });
  if (subtitle) {
    s.addText(subtitle, { x: MX, y: 1.0, w: W - 2 * MX, h: 0.4, fontFace: FONT, fontSize: 14, color: C.muted, margin: 0 });
  }
  return s;
}

interface Tile {
  value: string;
  label: string;
  /** e.g. "+12% vs Q3 2026" */
  delta?: string | null;
  tone?: "good" | "risk" | "neutral";
}

function tile(s: Slide, t: Tile, x: number, y: number, w: number, h: number) {
  s.addShape("roundRect", { x, y, w, h, fill: { color: C.panel }, line: { color: C.line, width: 0.75 }, rectRadius: 0.08 });
  s.addText(t.value, { x: x + 0.2, y: y + 0.15, w: w - 0.4, h: 0.75, fontFace: FONT, fontSize: t.value.length > 7 ? 24 : 32, bold: true, color: C.ink, margin: 0, valign: "middle" });
  s.addText(t.label, { x: x + 0.2, y: y + 0.9, w: w - 0.4, h: 0.35, fontFace: FONT, fontSize: 12, color: C.muted, margin: 0 });
  if (t.delta) {
    const color = t.tone === "good" ? C.good : t.tone === "risk" ? C.risk : C.faint;
    s.addText(t.delta, { x: x + 0.2, y: y + 1.22, w: w - 0.4, h: 0.3, fontFace: FONT, fontSize: 10.5, color, margin: 0 });
  }
}

function bullets(s: Slide, items: string[], x: number, y: number, w: number, h: number, fontSize = 15) {
  if (!items.length) return;
  s.addText(
    items.map((t) => ({ text: clean(t, 220), options: { bullet: { indent: 18 }, breakLine: true, paraSpaceAfter: 8 } })),
    { x, y, w, h, fontFace: FONT, fontSize, color: C.ink, valign: "top", margin: 0 },
  );
}

function sectionLabel(s: Slide, text: string, x: number, y: number, w: number) {
  s.addText(text.toUpperCase(), { x, y, w, h: 0.3, fontFace: FONT, fontSize: 10.5, bold: true, color: C.muted, charSpacing: 1.5, margin: 0 });
}

function empty(s: Slide, text: string, x: number, y: number, w: number, h: number) {
  s.addShape("rect", { x, y, w, h, fill: { color: C.panel }, line: { color: C.line, width: 0.75, dashType: "dash" } });
  s.addText(text, { x, y, w, h, fontFace: FONT, fontSize: 13, color: C.faint, align: "center", valign: "middle" });
}

/** Tone for a change: up is good for some measures, bad for others. */
function tone(now: number, before: number, upIsGood: boolean | null): Tile["tone"] {
  if (upIsGood === null || now === before) return "neutral";
  return now > before === upIsGood ? "good" : "risk";
}

const vs = (now: number, before: number, label: string) => {
  const c = change(now, before);
  if (!c) return null;
  return c === "new" ? `None in ${label}` : `${c} vs ${label} (${before})`;
};

const sliceColors = (slices: Slice[]) => slices.map((s) => PRIORITY[s.value] ?? C.faint);

// ---------------------------------------------------------------------------
// Slides

function titleSlide(pptx: PptxGenJS, d: QbrData) {
  const s = pptx.addSlide();
  s.background = { color: C.ink };
  s.addShape("rect", { x: MX, y: 2.35, w: 0.12, h: 2.3, fill: { color: C.accent }, line: { color: C.accent, width: 0 } });
  s.addText("Quarterly Business Review", { x: MX + 0.4, y: 2.3, w: 11, h: 0.5, fontFace: FONT, fontSize: 18, color: "B8BFCC", margin: 0 });
  s.addText(clean(d.account.name, 80), { x: MX + 0.4, y: 2.8, w: 11.5, h: 1.1, fontFace: FONT, fontSize: 48, bold: true, color: C.white, margin: 0, fit: "shrink" });
  s.addText(periodTitle(d), { x: MX + 0.4, y: 3.95, w: 11, h: 0.6, fontFace: FONT, fontSize: 24, color: C.white, margin: 0 });
  const by = [d.preparedBy && `Prepared by ${clean(d.preparedBy, 80)}`, d.generatedAt.toISOString().slice(0, 10)].filter(Boolean).join(" · ");
  s.addText(by, { x: MX + 0.4, y: 6.4, w: 11, h: 0.4, fontFace: FONT, fontSize: 13, color: "8A93A3", margin: 0 });
}

function summarySlide(pptx: PptxGenJS, d: QbrData) {
  const s = contentSlide(pptx, "Executive summary", periodTitle(d));
  const prev = d.previous.label;
  const sla = d.sla && d.sla.met + d.sla.breached > 0 ? slaCompliance(d.sla.met, d.sla.breached) : null;
  const prevSla = d.sla ? slaCompliance(d.sla.prevMet, d.sla.prevBreached) : null;
  const tiles: Tile[] = [
    { value: String(d.opened), label: "Cases opened", delta: vs(d.opened, d.prevOpened, prev), tone: "neutral" },
    { value: String(d.resolved), label: "Cases resolved", delta: vs(d.resolved, d.prevResolved, prev), tone: tone(d.resolved, d.prevResolved, true) },
    {
      value: d.resolution ? days(d.resolution.median_days) : "—",
      label: "Median time to resolve",
      delta: d.resolution ? `${d.resolution.sample} resolved case${d.resolution.sample === 1 ? "" : "s"}` : "No cases resolved",
    },
    {
      value: sla === null ? "—" : `${sla}%`,
      label: "SLA compliance",
      delta: sla === null ? (d.sla ? "No SLAs this quarter" : "SLA data not available") : prevSla === null ? null : `${prevSla}% in ${prev}`,
      tone: sla === null || prevSla === null ? "neutral" : tone(sla, prevSla, true),
    },
    { value: String(d.openNow), label: "Open cases now", delta: `${urgentOpen(d)} critical/high` },
  ];
  const tw = 2.3;
  const gap = (W - 2 * MX - tiles.length * tw) / (tiles.length - 1);
  tiles.forEach((t, i) => tile(s, t, MX + i * (tw + gap), 1.65, tw, 1.65));

  const takeaways = d.highlights.length ? d.highlights : observations(d);
  sectionLabel(s, d.highlights.length ? "Highlights" : "What the data shows", MX, 3.7, 6);
  bullets(s, takeaways.slice(0, 6), MX, 4.1, W - 2 * MX, 2.8, 16);
}

function volumeSlide(pptx: PptxGenJS, d: QbrData) {
  const s = contentSlide(pptx, "Case volume", "Cases opened and resolved by month");
  const any = d.months.some((m) => m.opened || m.resolved);
  if (!any) {
    empty(s, "No cases opened or resolved this quarter", MX, 1.7, 8.2, 5);
  } else {
    s.addChart(
      pptx.ChartType.bar,
      [
        { name: "Opened", labels: d.months.map((m) => m.label), values: d.months.map((m) => m.opened) },
        { name: "Resolved", labels: d.months.map((m) => m.label), values: d.months.map((m) => m.resolved) },
      ],
      {
        x: MX, y: 1.6, w: 8.4, h: 5.2,
        barDir: "col", barGrouping: "clustered", barGapWidthPct: 60,
        chartColors: [C.accent, C.good],
        showLegend: true, legendPos: "b", legendFontFace: FONT, legendFontSize: 12, legendColor: C.muted,
        showValue: true, dataLabelFontFace: FONT, dataLabelFontSize: 11, dataLabelColor: C.ink, dataLabelPosition: "outEnd",
        catAxisLabelFontFace: FONT, catAxisLabelFontSize: 12, catAxisLabelColor: C.muted, catAxisLineShow: false,
        valAxisHidden: true, valGridLine: { style: "none" },
      },
    );
  }
  const net = d.resolved - d.opened;
  const x = 9.5;
  const w = W - MX - x;
  tile(s, { value: String(d.opened), label: "Opened", delta: vs(d.opened, d.prevOpened, d.previous.label) }, x, 1.7, w, 1.55);
  tile(s, { value: String(d.resolved), label: "Resolved", delta: vs(d.resolved, d.prevResolved, d.previous.label), tone: tone(d.resolved, d.prevResolved, true) }, x, 3.45, w, 1.55);
  tile(
    s,
    { value: `${net > 0 ? "−" : net < 0 ? "+" : ""}${Math.abs(net)}`, label: "Backlog change", delta: net > 0 ? "Resolved more than opened" : net < 0 ? "Opened more than resolved" : "Steady", tone: net > 0 ? "good" : net < 0 ? "risk" : "neutral" },
    x, 5.2, w, 1.55,
  );
}

function mixSlide(pptx: PptxGenJS, d: QbrData) {
  const s = contentSlide(pptx, "Case mix", `Cases opened in ${d.period.label}, by priority and category`);
  sectionLabel(s, "By priority", MX, 1.6, 5);
  if (!d.openedByPriority.length) empty(s, "No cases opened", MX, 2.0, 5.4, 4.7);
  else {
    s.addChart(
      pptx.ChartType.doughnut,
      [{ name: "Priority", labels: d.openedByPriority.map((p) => p.label), values: d.openedByPriority.map((p) => p.count) }],
      {
        x: MX, y: 1.95, w: 5.4, h: 4.85, holeSize: 55,
        chartColors: sliceColors(d.openedByPriority),
        showLegend: true, legendPos: "r", legendFontFace: FONT, legendFontSize: 12, legendColor: C.ink,
        showValue: true, showPercent: false, showLabel: false, dataLabelColor: C.ink, dataLabelFontSize: 11,
        dataLabelPosition: "bestFit",
      },
    );
  }

  const x = 6.6;
  const w = W - MX - x;
  sectionLabel(s, "By category", x, 1.6, w);
  const cats = d.openedByCategory.slice(0, 8);
  if (!cats.length) empty(s, "No cases opened", x, 2.0, w, 4.7);
  else {
    // Horizontal bars draw bottom-up, so reverse to put the biggest category on top.
    const rev = [...cats].reverse();
    s.addChart(pptx.ChartType.bar, [{ name: "Cases", labels: rev.map((c) => c.label || "(none)"), values: rev.map((c) => c.count) }], {
      x, y: 1.95, w, h: 4.85,
      barDir: "bar", chartColors: [C.accent], barGapWidthPct: cats.length < 4 ? 300 : 45,
      catAxisLabelFontFace: FONT, catAxisLabelFontSize: 12, catAxisLabelColor: C.ink, catAxisLineShow: false,
      valAxisHidden: true, valGridLine: { style: "none" },
      showValue: true, dataLabelFontSize: 11, dataLabelColor: C.ink, dataLabelPosition: "outEnd",
    });
  }
}

function serviceSlide(pptx: PptxGenJS, d: QbrData) {
  const s = contentSlide(pptx, "Service levels", "SLA performance and resolution time");
  const x2 = 7.4;
  if (!d.sla) {
    empty(s, "SLA data (task_sla) isn't available to this connection", MX, 1.7, 6.4, 5);
  } else if (d.sla.met + d.sla.breached + d.sla.prevMet + d.sla.prevBreached === 0) {
    empty(s, "No SLAs started in either quarter", MX, 1.7, 6.4, 5);
  } else {
    sectionLabel(s, "SLAs started, by outcome", MX, 1.6, 6.4);
    s.addChart(
      pptx.ChartType.bar,
      [
        { name: "Met / in progress", labels: [d.previous.label, d.period.label], values: [d.sla.prevMet, d.sla.met] },
        { name: "Breached", labels: [d.previous.label, d.period.label], values: [d.sla.prevBreached, d.sla.breached] },
      ],
      {
        x: MX, y: 1.95, w: 6.4, h: 4.85,
        barDir: "col", barGrouping: "stacked", barGapWidthPct: 80, chartColors: [C.good, C.risk],
        showLegend: true, legendPos: "b", legendFontFace: FONT, legendFontSize: 12, legendColor: C.muted,
        showValue: true, dataLabelColor: C.white, dataLabelFontSize: 11,
        catAxisLabelFontFace: FONT, catAxisLabelFontSize: 12, catAxisLabelColor: C.muted, catAxisLineShow: false,
        valAxisHidden: true, valGridLine: { style: "none" },
      },
    );
  }

  const w = (W - MX - x2 - 0.3) / 2;
  const sla = d.sla ? slaCompliance(d.sla.met, d.sla.breached) : null;
  const prevSla = d.sla ? slaCompliance(d.sla.prevMet, d.sla.prevBreached) : null;
  tile(s, { value: sla === null ? "—" : `${sla}%`, label: "SLA compliance", delta: prevSla === null ? null : `${prevSla}% in ${d.previous.label}`, tone: sla === null || prevSla === null ? "neutral" : tone(sla, prevSla, true) }, x2, 1.7, w, 1.6);
  tile(s, { value: d.sla ? String(d.sla.breached) : "—", label: "SLA breaches", delta: d.sla ? vs(d.sla.breached, d.sla.prevBreached, d.previous.label) : null, tone: d.sla ? tone(d.sla.breached, d.sla.prevBreached, false) : "neutral" }, x2 + w + 0.3, 1.7, w, 1.6);
  tile(s, { value: d.resolution ? days(d.resolution.median_days) : "—", label: "Median time to resolve", delta: d.resolution ? `${d.resolution.sample} case${d.resolution.sample === 1 ? "" : "s"}` : null }, x2, 3.5, w, 1.6);
  tile(s, { value: d.resolution ? days(d.resolution.avg_days) : "—", label: "Average time to resolve", delta: d.resolution ? "Skewed by long-running cases" : null }, x2 + w + 0.3, 3.5, w, 1.6);
  tile(
    s,
    { value: String(d.escalatedOpened), label: "Escalated cases opened", delta: d.account.active_escalation ? `Active account escalation: ${clean(d.account.active_escalation, 40)}` : "No active account escalation", tone: d.account.active_escalation ? "risk" : "neutral" },
    x2, 5.3, W - MX - x2, 1.5,
  );
}

function backlogSlide(pptx: PptxGenJS, d: QbrData) {
  const s = contentSlide(pptx, "Open backlog", `${d.openNow} open case${d.openNow === 1 ? "" : "s"} as of ${d.generatedAt.toISOString().slice(0, 10)}`);
  const tw = 9.3;
  if (!d.topOpen.length) empty(s, "No open cases", MX, 1.7, tw, 5);
  else {
    sectionLabel(s, d.openNow > d.topOpen.length ? `Top ${d.topOpen.length} by priority, then age` : "By priority, then age", MX, 1.6, tw);
    const head = (text: string, align: "left" | "right" = "left") => ({
      text,
      options: { bold: true, color: C.muted, fontSize: 10.5, align, fill: { color: C.panel } },
    });
    const rows = [
      [head("Case"), head("Summary"), head("Priority"), head("State"), head("Age (days)", "right")],
      ...d.topOpen.map((c) => [
        { text: clean(c.number, 20), options: { bold: true } },
        { text: clean(c.short_description, 90) },
        { text: clean(c.priority, 20), options: { color: c.priority.startsWith("1") ? PRIORITY["1"] : c.priority.startsWith("2") ? PRIORITY["2"] : C.ink } },
        { text: clean(c.state, 30) },
        { text: String(c.age_days), options: { align: "right" as const } },
      ]),
    ];
    s.addTable(rows, {
      x: MX, y: 1.95, w: tw, colW: [1.25, 4.45, 1.3, 1.3, 1.0],
      fontFace: FONT, fontSize: 11, color: C.ink, valign: "middle", rowH: 0.42,
      border: { type: "solid", pt: 0.5, color: C.line }, margin: 0.06, autoPage: false,
    });
  }

  const x = MX + tw + 0.4;
  const w = W - MX - x;
  sectionLabel(s, "Open by priority", x, 1.6, w);
  const total = d.openByPriority.reduce((n, p) => n + p.count, 0);
  d.openByPriority.forEach((p, i) => {
    const y = 2.0 + i * 0.62;
    s.addShape("rect", { x, y: y + 0.08, w: 0.18, h: 0.18, fill: { color: PRIORITY[p.value] ?? C.faint }, line: { color: PRIORITY[p.value] ?? C.faint, width: 0 } });
    s.addText(clean(p.label, 30), { x: x + 0.3, y, w: w - 1.0, h: 0.34, fontFace: FONT, fontSize: 13, color: C.ink, margin: 0 });
    s.addText(String(p.count), { x: x + w - 0.7, y, w: 0.7, h: 0.34, fontFace: FONT, fontSize: 13, bold: true, color: C.ink, align: "right", margin: 0 });
    const share = total ? p.count / total : 0;
    s.addShape("rect", { x: x + 0.3, y: y + 0.38, w: Math.max(0.02, (w - 0.3) * share), h: 0.07, fill: { color: PRIORITY[p.value] ?? C.faint }, line: { color: PRIORITY[p.value] ?? C.faint, width: 0 } });
  });
}

function nextStepsSlide(pptx: PptxGenJS, d: QbrData) {
  const given = d.nextSteps.length > 0;
  const s = contentSlide(pptx, "Next steps", given ? undefined : "Suggested from the case data: edit before presenting");
  bullets(s, given ? d.nextSteps : suggestedNextSteps(d), MX, 1.7, W - 2 * MX, 5, 18);
}

function notesSlide(pptx: PptxGenJS, d: QbrData) {
  const s = contentSlide(pptx, "Data notes", "How these numbers were produced");
  const defs = [
    `Source: ServiceNow customer service cases (sn_customerservice_case) for ${clean(d.account.name, 80)}${d.account.number ? ` (${d.account.number})` : ""}, read with this connection's ServiceNow permissions, so cases it can't see are not counted.`,
    `Period: ${d.period.start} to ${d.period.end} (end exclusive)${d.toDate ? ", quarter to date" : ""}, compared with ${d.previous.label}. Dates use the ServiceNow user's time zone.`,
    "Open: active cases not in the Resolved state. Opened: cases whose opened date falls in the period. Resolved: cases whose resolved date (or closed date, when there is none) falls in the period.",
    "Time to resolve: from opened to resolved (or closed), calendar time, for cases resolved in the period.",
    d.sla
      ? "SLA compliance: share of SLAs started in the period that have not breached (task_sla.has_breached); SLAs still running count as met."
      : "SLA data was not included: task_sla is not readable through this connection.",
    `Generated ${d.generatedAt.toISOString().replace("T", " ").slice(0, 16)} UTC.`,
    ...d.notes,
  ];
  bullets(s, defs, MX, 1.7, W - 2 * MX, 5.1, 13);
}
