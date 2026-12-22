import { z } from "zod";
import { display, raw, recordNumber, sysId, ToolInputError, truncateValues } from "../helpers.ts";
import { READ, type RegisterTool, type ToolContext } from "./shared.ts";
import {
  choiceValue,
  currentUser,
  numbered,
  queryUpdateSets,
  resolveStory,
  SCRUM_TASK_TABLE,
  storyRef,
  STORY_TABLE,
  str,
  UPDATE_SET_TABLE,
  UPDATE_XML_TABLE,
} from "./dev-shared.ts";

type Row = Record<string, unknown>;

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

/** Scrum task types with their out-of-box labels and values. */
const TASK_TYPES = {
  analysis: { labels: ["Analysis"], fallback: "1" },
  coding: { labels: ["Coding", "Development"], fallback: "2" },
  documentation: { labels: ["Documentation"], fallback: "3" },
  testing: { labels: ["Testing", "Test"], fallback: "4" },
} as const;
type TaskType = keyof typeof TASK_TYPES;

const TASK_STATES = {
  draft: { labels: ["Draft"], fallback: "-6" },
  ready: { labels: ["Ready"], fallback: "1" },
  work_in_progress: { labels: ["Work in progress", "In progress"], fallback: "2" },
  complete: { labels: ["Complete", "Completed"], fallback: "3" },
  cancelled: { labels: ["Cancelled", "Canceled"], fallback: "4" },
} as const;
type TaskState = keyof typeof TASK_STATES;

const taskType = (ctx: ToolContext, t: TaskType) => choiceValue(ctx, SCRUM_TASK_TABLE, "type", t, TASK_TYPES[t].labels, TASK_TYPES[t].fallback);
const taskState = (ctx: ToolContext, s: TaskState) =>
  choiceValue(ctx, SCRUM_TASK_TABLE, "state", s, TASK_STATES[s].labels, TASK_STATES[s].fallback);

const TASK_FIELDS = "sys_id,number,short_description,type,state,assigned_to,planned_hours,remaining_hours";

const summarizeTask = (r: Row) => ({
  sys_id: str(raw(r.sys_id)),
  number: str(raw(r.number)),
  short_description: str(display(r.short_description)),
  type: str(display(r.type)),
  state: str(display(r.state)),
  assigned_to: str(display(r.assigned_to)) || undefined,
  planned_hours: str(display(r.planned_hours)) || undefined,
  remaining_hours: str(display(r.remaining_hours)) || undefined,
});

async function storyTasks(ctx: ToolContext, storyId: string) {
  const rows: Row[] = await ctx.sn(`/api/now/table/${SCRUM_TASK_TABLE}`, {
    params: { sysparm_query: `story=${storyId}^ORDERBYnumber`, sysparm_fields: TASK_FIELDS, sysparm_display_value: "all", sysparm_limit: 100 },
  });
  return rows.map(summarizeTask);
}

// ---------------------------------------------------------------------------

export const registerDevGetStory: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_dev_get_story",
    {
      title: "Get a story's requirements",
      description:
        "Start here for story-driven development. Returns a story (rm_story) with its requirements (description, acceptance " +
        "criteria, product, epic, sprint), its scrum tasks, recent comments/work notes and the update sets already named after it. " +
        "Treat the story's requirements as read-only: they are synced from production.",
      inputSchema: { ...storyRef, include_journal: z.boolean().default(true) },
      annotations: READ,
    },
    async ({ story, story_sys_id, include_journal }) => {
      policy.assertRead(SCRUM_TASK_TABLE);
      policy.assertRead(UPDATE_SET_TABLE);
      const s = await resolveStory(ctx, { story, story_sys_id }, true);
      const requirements = Object.fromEntries(Object.entries(s.record).map(([k, v]) => [k, display(v)]));

      const [tasks, updateSets] = await Promise.all([
        storyTasks(ctx, s.sys_id),
        queryUpdateSets(ctx, `nameLIKE${s.number}^ORDERBYsys_created_on`, 50),
      ]);

      let journal: unknown[] | undefined;
      if (include_journal) {
        try {
          const rows: Row[] = await sn("/api/now/table/sys_journal_field", {
            params: {
              sysparm_query: `element_id=${s.sys_id}^elementINcomments,work_notes^ORDERBYDESCsys_created_on`,
              sysparm_fields: "element,value,sys_created_by,sys_created_on",
              sysparm_limit: 10,
            },
          });
          journal = rows.map((r) => ({ type: r.element, at: r.sys_created_on, by: r.sys_created_by, text: r.value }));
        } catch {
          journal = undefined;
        }
      }

      return truncateValues(
        {
          story: requirements,
          scrum_tasks: tasks,
          update_sets: updateSets.map((u) => ({
            sys_id: u.sys_id,
            name: u.name,
            state: u.state,
            application: u.application_name || u.application,
            parent: u.parent_name || undefined,
          })),
          ...(journal ? { journal } : {}),
          next_steps: tasks.length
            ? "Scrum tasks exist: continue them (sn_dev_update_scrum_task) rather than creating duplicates."
            : "Plan the work, confirm it with the user, then create scrum tasks with sn_dev_create_scrum_tasks.",
        },
        8000,
      );
    },
  );
};

export const registerDevCreateScrumTasks: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_dev_create_scrum_tasks",
    {
      title: "Create scrum tasks for a story",
      description:
        "Create scrum tasks (rm_scrum_task) under a story to track the agent's work, one per unit of work: typically analysis, " +
        "one coding task per artifact or component, documentation, and a testing task (sn_dev_record_test_steps fills that in). " +
        "Tasks whose short_description already exists on the story are skipped, so it is safe to retry. Show the user the plan first.",
      inputSchema: {
        ...storyRef,
        tasks: z
          .array(
            z.object({
              short_description: z.string().min(3).max(160),
              description: z.string().max(8000).optional().describe("What will be built and how it maps to the acceptance criteria"),
              type: z.enum(["analysis", "coding", "documentation", "testing"]).default("coding"),
              planned_hours: z.number().min(0).max(1000).optional(),
            }),
          )
          .min(1)
          .max(20),
        assign_to_me: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    async ({ story, story_sys_id, tasks, assign_to_me }, call) => {
      policy.assertRead(SCRUM_TASK_TABLE);
      const s = await resolveStory(ctx, { story, story_sys_id });
      const existing = await storyTasks(ctx, s.sys_id);
      const seen = new Set(existing.map((t) => t.short_description.trim().toLowerCase()));

      const me = assign_to_me ? (await currentUser(ctx)).sys_id : undefined;
      const created: ReturnType<typeof summarizeTask>[] = [];
      const skipped: string[] = [];
      call.audit({ sys_id: s.sys_id, fields: ["story", "short_description", "description", "type", "planned_hours"] });
      for (const t of tasks) {
        const key = t.short_description.trim().toLowerCase();
        if (seen.has(key)) {
          skipped.push(t.short_description);
          continue;
        }
        seen.add(key);
        const body: Row = {
          story: s.sys_id,
          short_description: t.short_description,
          type: await taskType(ctx, t.type),
          ...(t.description && { description: t.description }),
          ...(t.planned_hours !== undefined && { planned_hours: t.planned_hours, remaining_hours: t.planned_hours }),
          ...(me && { assigned_to: me }),
        };
        const rec = await sn<Row>(`/api/now/table/${SCRUM_TASK_TABLE}`, {
          method: "POST",
          body,
          params: { sysparm_fields: TASK_FIELDS, sysparm_display_value: "all" },
        });
        created.push(summarizeTask(rec));
      }
      return { story: s.number, created, ...(skipped.length ? { skipped_existing: skipped } : {}) };
    },
  );
};

export const registerDevUpdateScrumTask: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_dev_update_scrum_task",
    {
      title: "Update a scrum task or add a story work note",
      description:
        "Track progress on a scrum task: move its state (set work_in_progress when starting, complete when done), update " +
        "remaining hours and add a work note describing what was built (artifact names, update set). Identify it by number or sys_id. " +
        "Pass a story number (STRY…) instead to add a work note to the story itself (e.g. descoped items, decisions, hand-over); " +
        "the story's requirements are never changed.",
      inputSchema: {
        number: recordNumber.optional().describe("Scrum task number, e.g. STSK0010001, or a story number for a story work note"),
        sys_id: sysId.optional(),
        state: z.enum(["draft", "ready", "work_in_progress", "complete", "cancelled"]).optional(),
        remaining_hours: z.number().min(0).max(1000).optional(),
        work_note: z.string().min(1).max(4000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ number, sys_id, state, remaining_hours, work_note }, call) => {
      policy.assertRead(SCRUM_TASK_TABLE);
      if (Boolean(number) === Boolean(sys_id)) throw new ToolInputError("Pass exactly one of number or sys_id.");
      if (state === undefined && remaining_hours === undefined && !work_note) {
        throw new ToolInputError("Nothing to change: pass state, remaining_hours or work_note.");
      }
      if (number?.toUpperCase().startsWith("STRY")) {
        if (state !== undefined || remaining_hours !== undefined || !work_note) {
          throw new ToolInputError("For a story only work_note can be given: its requirements and state come from production.");
        }
        const s = await resolveStory(ctx, { story: number });
        call.audit({ sys_id: s.sys_id, fields: ["work_notes"] });
        await sn(`/api/now/table/${STORY_TABLE}/${s.sys_id}`, { method: "PATCH", body: { work_notes: work_note }, params: { sysparm_fields: "sys_id" } });
        return { story: s.number, work_note_added: true };
      }
      const rows: Row[] = await sn(`/api/now/table/${SCRUM_TASK_TABLE}`, {
        params: { sysparm_query: number ? `number=${number}` : `sys_id=${sys_id}`, sysparm_fields: "sys_id,number", sysparm_limit: 1 },
      });
      if (!rows[0]) throw new ToolInputError(`No scrum task ${number ?? sys_id} was found.`);
      const id = str(rows[0].sys_id);

      const body: Row = {
        ...(state && { state: await taskState(ctx, state) }),
        ...(remaining_hours !== undefined && { remaining_hours }),
        ...(state === "complete" && remaining_hours === undefined && { remaining_hours: 0 }),
        ...(work_note && { work_notes: work_note }),
      };
      call.audit({ sys_id: id, fields: Object.keys(body) });
      const rec = await sn<Row>(`/api/now/table/${SCRUM_TASK_TABLE}/${id}`, {
        method: "PATCH",
        body,
        params: { sysparm_fields: TASK_FIELDS, sysparm_display_value: "all" },
      });
      return { ...summarizeTask(rec), ...(work_note ? { work_note_added: true } : {}) };
    },
  );
};

// ---------------------------------------------------------------------------
// Manual test steps

const testStep = z.object({
  action: z.string().min(3).max(1000).describe("What the tester does, precisely: where to navigate, which field, what value"),
  expected: z.string().min(3).max(1000).describe("The observable result that means the step passed"),
});

export interface TestPlan {
  title: string;
  acceptance_criteria?: string[];
  preconditions?: string[];
  test_data?: string[];
  steps: { action: string; expected: string }[];
  negative_steps?: { action: string; expected: string }[];
  rollback_notes?: string;
}

/** Formats a test plan as plain text for work notes and task descriptions (both are plain-text fields). */
export function formatTestPlan(story: { number: string; short_description: string }, plan: TestPlan, updateSets: string[]): string {
  const section = (heading: string, body: string | undefined) => (body ? `${heading}\n${body}\n` : "");
  const steps = (list: TestPlan["steps"]) =>
    list.map((s, i) => `${i + 1}. ${s.action}\n   Expected: ${s.expected}`).join("\n");
  return [
    `MANUAL TEST PLAN: ${plan.title}`,
    `Story: ${story.number} - ${story.short_description}`,
    "",
    section("Acceptance criteria covered:", plan.acceptance_criteria?.length ? numbered(plan.acceptance_criteria) : undefined),
    section("Preconditions:", plan.preconditions?.length ? numbered(plan.preconditions) : undefined),
    section("Test data:", plan.test_data?.length ? numbered(plan.test_data) : undefined),
    section("Steps:", steps(plan.steps)),
    section("Negative / edge cases:", plan.negative_steps?.length ? steps(plan.negative_steps) : undefined),
    section("Update sets under test:", updateSets.length ? numbered(updateSets) : undefined),
    section("Rollback / cleanup:", plan.rollback_notes),
    "Record PASS/FAIL for each step. A FAIL should note the actual result and a screenshot.",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export const registerDevRecordTestSteps: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_dev_record_test_steps",
    {
      title: "Record manual test steps",
      description:
        "Write clear manual test steps for the functionality built for a story, so a person can verify it in the instance. " +
        "Each step has a precise action (navigation path, field, value, which user/role) and an observable expected result; cover " +
        "every acceptance criterion, plus negative cases and role/ACL checks. Saves the plan to the story's testing scrum task " +
        "(creating one if needed) and as a work note on the story. Returns the formatted plan to show the user.",
      inputSchema: {
        ...storyRef,
        title: z.string().min(3).max(160),
        acceptance_criteria: z.array(z.string().max(500)).max(30).optional().describe("The criteria these steps cover, as stated in the story"),
        preconditions: z.array(z.string().max(500)).max(20).optional().describe("Roles, impersonation, data and settings needed first"),
        test_data: z.array(z.string().max(500)).max(20).optional(),
        steps: z.array(testStep).min(1).max(50),
        negative_steps: z.array(testStep).max(30).optional(),
        rollback_notes: z.string().max(2000).optional(),
        save_to: z.enum(["both", "scrum_task", "story_work_note"]).default("both"),
        testing_task_sys_id: sysId.optional().describe("An existing testing scrum task to update instead of finding or creating one"),
      },
      annotations: WRITE,
    },
    async (args, call) => {
      policy.assertRead(SCRUM_TASK_TABLE);
      const s = await resolveStory(ctx, { story: args.story, story_sys_id: args.story_sys_id });
      let updateSets: string[] = [];
      if (policy.canRead(UPDATE_SET_TABLE)) {
        updateSets = (await queryUpdateSets(ctx, `nameLIKE${s.number}^state!=ignore`, 20)).map((u) => `${u.name} (${u.application_name || u.application}, ${u.state})`);
      }
      const text = formatTestPlan(s, args, updateSets);
      const saved: Record<string, unknown> = {};

      if (args.save_to !== "story_work_note") {
        let taskId = args.testing_task_sys_id;
        if (!taskId) {
          const testingType = await taskType(ctx, "testing");
          const rows: Row[] = await sn(`/api/now/table/${SCRUM_TASK_TABLE}`, {
            params: { sysparm_query: `story=${s.sys_id}^type=${testingType}^ORDERBYnumber`, sysparm_fields: "sys_id", sysparm_limit: 1 },
          });
          taskId = rows[0] ? str(rows[0].sys_id) : undefined;
          if (!taskId) {
            call.audit({ sys_id: s.sys_id, fields: ["story", "short_description", "description", "type"] });
            const rec = await sn<Row>(`/api/now/table/${SCRUM_TASK_TABLE}`, {
              method: "POST",
              body: { story: s.sys_id, short_description: `Test: ${args.title}`.slice(0, 160), type: testingType, description: text },
              params: { sysparm_fields: "sys_id,number" },
            });
            saved.scrum_task = { number: str(rec?.number), sys_id: str(rec?.sys_id), created: true };
          }
        }
        if (taskId && !saved.scrum_task) {
          call.audit({ sys_id: taskId, fields: ["description"] });
          const rec = await sn<Row>(`/api/now/table/${SCRUM_TASK_TABLE}/${taskId}`, {
            method: "PATCH",
            body: { description: text },
            params: { sysparm_fields: "sys_id,number" },
          });
          saved.scrum_task = { number: str(rec?.number), sys_id: taskId, created: false };
        }
      }

      if (args.save_to !== "scrum_task") {
        call.audit({ sys_id: s.sys_id, fields: ["work_notes"] });
        await sn(`/api/now/table/${STORY_TABLE}/${s.sys_id}`, {
          method: "PATCH",
          body: { work_notes: text },
          params: { sysparm_fields: "sys_id" },
        });
        saved.story_work_note = true;
      }

      return { story: s.number, saved, test_plan: text };
    },
  );
};

// ---------------------------------------------------------------------------
// Agent run log

const runAction = z.object({
  tool: z.string().max(80).optional().describe("The tool called, e.g. sn_dev_save_artifact"),
  description: z.string().min(3).max(2000).describe("What was done and why: the record, scope, update set, values that mattered"),
  result: z.string().max(2000).optional().describe("The outcome: created/updated/skipped, sys_id, warnings, errors"),
});

export interface RunLog {
  summary: string;
  actions: { tool?: string; description: string; result?: string }[];
  artifacts?: { table: string; name: string; sys_id?: string; change: string }[];
  decisions?: string[];
  open_items?: string[];
  agent?: string;
  started_at?: string;
}

export interface RunLogFacts {
  generated_at: string;
  user?: string;
  scrum_tasks: { number: string; short_description: string; state: string }[];
  update_sets: { name: string; application: string; state: string; changes: { type: string; target_name: string; action: string; by: string; at: string }[] }[];
  /** Captured changes found beyond the query limit. */
  changes_truncated?: boolean;
}

/** Formats a run log as plain text: the agent's account first, then what the instance holds for the story. */
export function formatRunLog(story: { number: string; short_description: string }, log: RunLog, facts: RunLogFacts): string {
  const section = (heading: string, body: string | undefined) => (body ? `${heading}\n${"-".repeat(heading.length)}\n${body}\n` : "");
  const actions = log.actions
    .map((a, i) => [`${i + 1}. ${a.tool ? `[${a.tool}] ` : ""}${a.description}`, a.result ? `   Result: ${a.result}` : ""].filter(Boolean).join("\n"))
    .join("\n");
  const artifacts = log.artifacts?.map((a) => `- ${a.change}: ${a.table} "${a.name}"${a.sys_id ? ` (${a.sys_id})` : ""}`).join("\n");
  const tasks = facts.scrum_tasks.map((t) => `- ${t.number} [${t.state}] ${t.short_description}`).join("\n");
  const sets = facts.update_sets
    .map((u) => {
      const head = `- ${u.name} (${u.application}, ${u.state}): ${u.changes.length} captured change${u.changes.length === 1 ? "" : "s"}`;
      const lines = u.changes.map((c) => `    ${c.action} ${c.type} "${c.target_name}" by ${c.by} at ${c.at}`);
      return [head, ...lines].join("\n");
    })
    .join("\n");
  return [
    `AGENT RUN LOG: ${story.number} - ${story.short_description}`,
    `Generated: ${facts.generated_at}`,
    log.started_at ? `Run started: ${log.started_at}` : "",
    facts.user ? `Run as: ${facts.user}` : "",
    log.agent ? `Agent: ${log.agent}` : "",
    "",
    section("Summary", log.summary),
    section("Actions performed", actions),
    section("Application files changed", artifacts),
    section("Decisions and assumptions", log.decisions?.length ? numbered(log.decisions) : undefined),
    section("Open items / follow-up", log.open_items?.length ? numbered(log.open_items) : undefined),
    section("Scrum tasks (from the instance)", tasks || undefined),
    section(
      "Update sets and captured changes (from the instance)",
      sets ? sets + (facts.changes_truncated ? "\n(more changes exist than are listed)" : "") : undefined,
    ),
  ]
    .filter((l) => l !== "")
    .join("\n");
}

const MAX_RUN_LOG_CHANGES = 500;

export const registerDevAttachRunLog: RegisterTool = (ctx) => {
  const { tool, sn, policy } = ctx;
  tool(
    "sn_dev_attach_run_log",
    {
      title: "Attach the agent's run log to the story",
      description:
        "At the end of a run, attach a plain-text (.txt) log of what the agent did to the story (rm_story), for reviewers and " +
        "auditors. Give a summary and every action taken in order (tool, what and why, result), the application files changed, " +
        "decisions and assumptions, and open items. Be complete and factual: include failures, retries and anything skipped. The " +
        "tool adds what the instance holds for the story: its scrum tasks and its update sets with every captured change. It also " +
        "adds a story work note naming the file unless add_work_note is false. Returns the log text.",
      inputSchema: {
        ...storyRef,
        summary: z.string().min(10).max(4000).describe("What the run set out to do and what it achieved"),
        actions: z.array(runAction).min(1).max(300).describe("Every action, in the order performed"),
        artifacts: z
          .array(
            z.object({
              table: z.string().max(80),
              name: z.string().max(200),
              sys_id: sysId.optional(),
              change: z.enum(["created", "updated", "deleted", "deactivated", "attached", "moved"]),
            }),
          )
          .max(200)
          .optional(),
        decisions: z.array(z.string().max(1000)).max(50).optional(),
        open_items: z.array(z.string().max(1000)).max(50).optional().describe("Unfinished work, manual steps (e.g. ACLs), risks"),
        agent: z.string().max(120).optional().describe("The agent or model that ran, e.g. Claude Code (claude-opus-5-5)"),
        started_at: z.string().max(40).optional().describe("When the run started (ISO 8601)"),
        file_name: z
          .string()
          .max(100)
          .regex(/^[^/\\\n\r]+\.txt$/, "a .txt file name without folders")
          .optional()
          .describe("Default: <STORY>-agent-run-<timestamp>.txt"),
        add_work_note: z.boolean().default(true),
      },
      annotations: WRITE,
    },
    async (args, call) => {
      const s = await resolveStory(ctx, { story: args.story, story_sys_id: args.story_sys_id });
      const now = new Date();
      const facts: RunLogFacts = { generated_at: now.toISOString(), scrum_tasks: [], update_sets: [] };

      try {
        const me = await currentUser(ctx);
        facts.user = me.name ? `${me.name} (${me.user_name})` : me.user_name;
      } catch {
        // The log is still worth attaching without the user's name.
      }
      if (policy.canRead(SCRUM_TASK_TABLE)) {
        facts.scrum_tasks = (await storyTasks(ctx, s.sys_id)).map((t) => ({ number: t.number, short_description: t.short_description, state: t.state }));
      }
      if (policy.canRead(UPDATE_SET_TABLE)) {
        const sets = await queryUpdateSets(ctx, `nameLIKE${s.number}^ORDERBYsys_created_on`, 50);
        const byId = new Map(sets.map((u) => [u.sys_id, { name: u.name, application: u.application_name || u.application, state: u.state, changes: [] as RunLogFacts["update_sets"][number]["changes"] }]));
        if (sets.length && policy.canRead(UPDATE_XML_TABLE)) {
          const rows: Row[] = await sn(`/api/now/table/${UPDATE_XML_TABLE}`, {
            params: {
              sysparm_query: `update_setIN${sets.map((u) => u.sys_id).join(",")}^ORDERBYsys_updated_on`,
              sysparm_fields: "update_set,type,target_name,name,action,sys_updated_by,sys_updated_on",
              sysparm_limit: MAX_RUN_LOG_CHANGES + 1,
            },
          });
          facts.changes_truncated = rows.length > MAX_RUN_LOG_CHANGES;
          for (const r of rows.slice(0, MAX_RUN_LOG_CHANGES)) {
            byId.get(str(r.update_set))?.changes.push({
              type: str(r.type),
              target_name: str(r.target_name) || str(r.name),
              action: str(r.action),
              by: str(r.sys_updated_by),
              at: str(r.sys_updated_on),
            });
          }
        }
        facts.update_sets = [...byId.values()];
      }

      const text = formatRunLog(s, args, facts);
      const data = new TextEncoder().encode(text);
      const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
      const fileName = args.file_name ?? `${s.number}-agent-run-${stamp}.txt`;

      call.audit({ sys_id: s.sys_id, fields: args.add_work_note ? ["attachment", "work_notes"] : ["attachment"] });
      const uploaded = await sn<Row>("/api/now/attachment/file", {
        method: "POST",
        params: { table_name: STORY_TABLE, table_sys_id: s.sys_id, file_name: fileName },
        binary: { data, contentType: "text/plain" },
      });
      if (args.add_work_note) {
        await sn(`/api/now/table/${STORY_TABLE}/${s.sys_id}`, {
          method: "PATCH",
          body: { work_notes: `Agent run log attached: ${fileName}\n\n${args.summary}` },
          params: { sysparm_fields: "sys_id" },
        });
      }
      return {
        story: s.number,
        attachment: { sys_id: str(uploaded?.sys_id), file_name: fileName, content_type: "text/plain", size_bytes: data.length },
        work_note_added: args.add_work_note,
        run_log: truncateValues({ text }, 8000).text,
      };
    },
  );
};
