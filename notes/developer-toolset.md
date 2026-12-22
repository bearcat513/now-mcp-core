# Developer toolset: building stories with an agent

The developer toolset lets an AI agent (Claude Code, Copilot, or any other MCP client) take a story (`rm_story`) and build it on a **sub-production** ServiceNow instance. The stories there are synced from production. The agent reads the requirements, plans and tracks its work in scrum tasks, packages every change in update sets (batched when a story spans several application scopes), and writes manual test steps for a person to follow.

The toolset is served only at **`/mcp/dev`**, never at the default `/mcp` endpoint.

> **Sub-production only.** These tools create and change application files (business rules, script includes, tables and so on) and complete update sets. Never point `/mcp/dev` at production. Nothing in the server checks which kind of instance it's talking to. Turning on the `development` write group is the only safeguard.

---

## 1. Setup

### Environment

Add these to `.env` (or your container's environment) for the sub-prod instance:

```bash
SN_INSTANCE=acmedev                 # the sub-prod instance
SN_AUTH_MODE=service                # or user, to act as each signed-in developer
SN_USER=dev.agent                   # service mode: a developer account (see roles below)
SN_PASSWORD=...

SN_READ_ONLY=false                  # master switch for writes
SN_WRITE_TOOLS=development          # add generic,comments if you also want those groups
MCP_PROFILES=dev                    # optional: serve only /mcp/dev from this process
```

**`SN_ALLOWED_TABLES`:** the dev profile has no table list of its own, because building means reading whatever configuration the story touches (portals, themes, widgets, catalog items, other apps' tables). If you set `SN_ALLOWED_TABLES`, it caps what the agent can read and write, so it must include at least:

```
rm_*,sys_update_set,sys_update_xml,sys_scope,sys_user_preference,sys_choice,sys_journal_field,
sys_db_object,sys_dictionary,sys_documentation,sys_metadata,sys_attachment,sys_user,sys_user_group
```

plus every application file table the agent should work with (e.g. `sys_script*`, `sys_ui_*`, `sys_properties`, `sp_*`, `sc_cat_item*`). Leave a table out to stop the agent from reading or writing it. The profile always denies tables that hold secrets (`discovery_credentials*`, `basic_auth_credentials`, `api_key_credentials`, `oauth_credential`, `sys_auth_profile_basic`, `sys_certificate`, `sys_user_token`), on top of `SN_DENIED_TABLES`. `SN_WRITABLE_TABLES` is **not** used by this toolset: each tool writes only its own tables.

### ServiceNow roles

The account the server acts as (the integration user in service mode, or each developer in user mode) needs:

- **To build:** `admin`, or delegated developer rights on each application scope the agent will build in
- **To read and write the story and its tasks:** read on `rm_story`; create and write on `rm_scrum_task` (e.g. `scrum_user` / `scrum_admin`)
- **To manage update sets:** read on `sys_update_set` and `sys_update_xml`, plus the rights to create and complete update sets
- **To switch scope and update set:** create and write on its **own** `sys_user_preference` records, which is how switching works

### Connect a client

```bash
bun run dev
claude mcp add --transport http servicenow-dev http://localhost:3000/mcp/dev
# with MCP_TOKEN set: add --header "Authorization: Bearer $MCP_TOKEN"
```

Check what's served with `curl localhost:3000/health`. With writes on, `dev` should list 21 tools. With `SN_READ_ONLY=true` it lists 9, and only `sn_dev_get_story`, `sn_dev_context` and `sn_dev_review_update_set` remain from the toolset.

---

## 2. The workflow

The profile sends the agent these steps as its server instructions, so a short prompt is usually enough:

> Build STRY0010001. Show me your plan before you create anything.

| Step | What the agent does | Tools |
|---|---|---|
| 1. Understand | Reads the story's description, acceptance criteria, existing scrum tasks, update sets and work notes. Looks at the existing configuration (tables, fields, choice values, existing scripts) before designing anything. | `sn_dev_get_story`, `sn_find_tables`, `sn_describe_table`, `sn_get_choices`, `sn_query` |
| 2. Plan | Proposes a design: which scope, which application files, and how each one meets an acceptance criterion. Once you agree, it creates scrum tasks. | `sn_dev_create_scrum_tasks` |
| 3. Update sets | Checks the current scope and update set, then creates one update set per story per scope. If the story spans several scopes, it first creates a batch parent. | `sn_dev_context`, `sn_dev_create_update_set`, `sn_dev_batch_update_sets` |
| 4. Build | Saves each application file in the scope it belongs to, attaches images and files, and deletes files the story removes. Moves the story's changes found in Default into the story's set. Before starting each task it marks it *Work in progress*. When done it marks it *Complete*, with a work note naming the files. | `sn_dev_save_artifact`, `sn_dev_attach_file`, `sn_dev_delete_artifact`, `sn_dev_move_updates`, `sn_dev_switch_context`, `sn_dev_update_scrum_task` |
| 5. Verify | Reviews the update sets and fixes what the review finds. | `sn_dev_review_update_set` |
| 6. Test | Writes manual test steps covering every acceptance criterion. | `sn_dev_record_test_steps` |
| 7. Hand over | Summarizes what was built, the update sets and the test plan, and attaches a log of the run to the story. It completes update sets only when you ask. | `sn_dev_attach_run_log`, `sn_dev_complete_update_set` |

### Prompts that work well

- *"Read STRY0010001 and tell me what you'd build and in which scope. Don't create anything yet."*
- *"Go ahead with that plan: create the scrum tasks and the update set, then build it."*
- *"This story touches x_acme_hr and global. Batch the update sets."*
- *"Review the update sets for STRY0010001 and fix anything that's wrong."*
- *"Write the manual test steps for STRY0010001. Assume the tester is an HR manager."*
- *"Everything passed testing. Complete the batch for STRY0010001."*

---

## 3. Tool reference

### Read

**`sn_dev_get_story`** — `story` (e.g. `STRY0010001`) or `story_sys_id`; `include_journal` (default true).
Returns the story's requirement fields (description, acceptance criteria, state, story points, product, epic, sprint, assignee and so on), its scrum tasks, any update sets whose name contains the story number, and the last 10 comments and work notes. Its `next_steps` hint tells the agent whether to create tasks or carry on with existing ones.

**`sn_dev_context`** — optional `story`, optional `scope_search`.
Shows the current application scope and update set, and warns when the update set is *Default*, isn't in progress, or belongs to a different scope from the current one. Lists in-progress update sets: the story's if you pass `story`, otherwise the ones you created. `scope_search` finds scopes by name or namespace (e.g. `"hr"` → `x_acme_hr`).

**`sn_dev_review_update_set`** — `update_set_sys_id` (with `include_children`, default true) **or** `story`; `limit` per set (default 200).
For each set (every set in a batch, or every set named after the story) it returns the number of changes, a breakdown by type, the list of changed records, and findings:
- *Empty*: nothing has been captured
- *Wrong scope*: changes that belong to a different application from the update set
- *DELETE*: changes that delete a record; confirm they're intended
- *Several authors*: someone else changed records in this set
- *Collisions*: the same record is also in another in-progress update set outside this batch

### Write (needs `SN_WRITE_TOOLS=development`)

**`sn_dev_create_scrum_tasks`** — `story`, `tasks[]` (`short_description`, optional `description`, `type`: `analysis` | `coding` | `documentation` | `testing`, optional `planned_hours`), `assign_to_me` (default true).
Creates `rm_scrum_task` records under the story. Remaining hours start out equal to planned hours. A task whose short description already exists on the story is skipped, so running it again is safe.

**`sn_dev_update_scrum_task`** — `number` (e.g. `STSK0010001`) or `sys_id`; any of `state` (`draft`, `ready`, `work_in_progress`, `complete`, `cancelled`), `remaining_hours`, `work_note`.
Setting `complete` without `remaining_hours` sets remaining hours to 0.

**`sn_dev_create_update_set`** — `story`, `scope` (namespace such as `x_acme_hr`, or `global`, or a sys_id), `title` (≤ 60 characters), optional `description`, `role` (`work` | `batch_parent`), optional `parent_sys_id`, optional `make_current`.
- Names follow `STRY0010001 - x_acme_hr - <title>` (or `STRY0010001 - Global - <title>`, or `STRY0010001 - Batch - <title>` for a batch parent), cut to 80 characters
- The description starts with `Story: STRY0010001 - <short description>`
- If an in-progress set with the same name already exists in that scope, it returns that set instead of creating one. If you pass a parent, it adds the existing set to it.
- A `work` set becomes current by default (scope and update set are both switched). A batch parent doesn't.

**`sn_dev_switch_context`** — `update_set_sys_id` (its scope is used), or `scope` + `story` (picks the story's in-progress set in that scope, ignoring batch parents), or `scope` alone (picks the update set you last used in that scope).
Refuses *Default* sets, sets that aren't in progress, and update sets from a different scope. It only writes preferences whose values differ, so calling it when you're already in the right context costs only a few reads.

**`sn_dev_batch_update_sets`** — `parent_sys_id`, `child_sys_ids[]` (up to 30).
Makes each set a child of the parent. Children can be in different scopes. Refuses closed sets, Default sets, and anything that would create a loop, such as making the parent's own ancestor its child. If a child moves from another parent, the result shows `previous_parent`.

**`sn_dev_save_artifact`** — `table`, optional `sys_id` (update; omit to create), `values` (field → value), `scope`, optional `update_set_sys_id`.
1. Checks every field name against the dictionary. Unknown, read-only and denied fields are refused, because ServiceNow would otherwise ignore them silently. Setting `sys_scope` or `sys_package` directly is refused.
2. Makes the scope and its update set current: the one you pass, or else the current one if it's already in that scope. If neither applies, it stops and tells the agent to switch or create an update set.
3. For an update, refuses records that belong to a different scope. The agent should switch to that scope or build in its own app, not change another app's files.
4. Writes, then checks which scope the record ended up in and which update set captured it. Any mismatch comes back in `warnings`.

The tables it can write: **any application file**, meaning any table that extends `sys_metadata` and is therefore captured in update sets. That covers business rules, script includes, client scripts, UI policies and actions, UI scripts and pages, data policies, system properties, tables (`sys_db_object`), fields (`sys_dictionary`), labels, choices, events, notifications, scheduled jobs, scripted REST APIs, form and list layout, roles, menus and modules, catalog items and variables, and Service Portal configuration (portals, themes and their CSS variables, widgets, pages, style sheets). Records of tables that don't extend `sys_metadata` are data, not configuration, and are refused. **ACLs are excluded**: they need `security_admin` elevation, which a REST session can't get, so the agent gives you the ACL definition to create by hand.

**`sn_dev_delete_artifact`** — `table`, `sys_id`, `scope`, optional `update_set_sys_id`.
Deletes an application file in its own scope after the same context switch and ownership check as a save, then checks that a `DELETE` was captured in the update set, so committing the set removes the file on the target instance too. The agent is told to prefer `active=false` and to confirm each deletion with you.

**`sn_dev_attach_file`** — `table`, `sys_id`, `scope`, optional `update_set_sys_id`, one of `source_attachment_sys_id` (copy an existing attachment, e.g. the logo attached to the story) or `content_base64` (with `file_name` and `content_type`), optional `image_field`.
With `image_field` (a `user_image` field such as `logo` on `sp_portal` or `sp_theme`) it uploads the image to the field and sets the field, which updates the record, so the image travels with it in the update set. Without it, the file becomes a plain attachment, and the result warns that plain attachments may not travel with the set. Files are limited to 5 MB.

**`sn_dev_move_updates`** — `target_update_set_sys_id`, and `update_xml_sys_ids[]` or `records[]` (`table` + `sys_id`, whose latest customer update moves).
Moves captured changes into the story's update set, typically changes someone made earlier in *Default*. Everything is checked before anything moves: the target must be in progress and not Default, every change must belong to the target set's application scope, and every source set must be in progress.

**`sn_dev_record_test_steps`** — `story`, `title`, `steps[]` (`action`, `expected`), optional `acceptance_criteria[]`, `preconditions[]`, `test_data[]`, `negative_steps[]`, `rollback_notes`, `save_to` (`both` | `scrum_task` | `story_work_note`), optional `testing_task_sys_id`.
Formats a plain-text test plan (shown below) and saves it as the description of the story's *Testing* scrum task. It uses the existing testing task if there is one and creates one if not. It also adds the plan as a work note on the story. The plan is returned too, so the agent can show it to you.

**`sn_dev_attach_run_log`** — `story`, `summary`, `actions[]` (`description`, optional `tool`, `result`), optional `artifacts[]` (`table`, `name`, `sys_id`, `change`), `decisions[]`, `open_items[]`, `agent`, `started_at`, `file_name` (must end in `.txt`), `add_work_note` (default true).
Attaches a plain-text log of the run to the story (`<STORY>-agent-run-<timestamp>.txt` by default). The agent writes its own account: a summary, every action in order with its result (failures and retries included), the files it changed, decisions and open items. The tool then appends what the instance holds, so the log can be checked against the agent's account: the story's scrum tasks with their states, and its update sets with every captured change (type, record, action, author, time; up to 500). Unless `add_work_note` is false it also adds a story work note naming the file. The server keeps no history between calls, so the actions list is only as complete as the agent makes it.

**`sn_dev_complete_update_set`** — `update_set_sys_id`, `allow_empty` (default false).
Marks the set Complete, along with every child in its batch. Refuses a set that is a child in a batch (the error names the top set to complete instead) and *Default* sets. Unless you pass `allow_empty`, it also refuses any set that has captured nothing; a batch parent with no changes of its own is fine. It returns the same findings as the review. Completing can't easily be undone, so the agent is told to show you the review and get your OK first.

---

## 4. What a test plan looks like

```
MANUAL TEST PLAN: Onboarding task auto-assignment
Story: STRY0010001 - Auto-assign onboarding tasks
Acceptance criteria covered:
1. Tasks are assigned to the location's HR group
Preconditions:
1. Impersonate an HR manager (role sn_hr_core.manager)
Steps:
1. Open HR > Onboarding > New and submit a case for a London employee
   Expected: Each onboarding task's Assignment group is London HR
Negative / edge cases:
1. Submit a case for an employee with no location
   Expected: Tasks fall back to the HR default group
Update sets under test:
1. STRY0010001 - x_acme_hr - Assignment (Acme HR, in progress)
Record PASS/FAIL for each step. A FAIL should note the actual result and a screenshot.
```

A good plan gives each step one action and one result you can see. It names the exact menu path, field, value and user or role. It covers every acceptance criterion, and it includes a negative case and an access check (what a user *without* the role sees).

---

## 5. Best practices the toolset enforces or encourages

| Practice | How |
|---|---|
| Never build in *Default* | `sn_dev_switch_context`, `sn_dev_save_artifact` and `sn_dev_batch_update_sets` refuse Default sets. `sn_dev_context` warns about them. `sn_dev_move_updates` brings earlier changes out of Default. |
| One update set per story per scope | Naming convention plus reuse of an existing set with the same name. Every change is captured in an update set of its own application, so a story that spans scopes needs one set per scope. |
| Batch multi-scope stories | Batch parent + children, completed together from the top set so they move together |
| Know where a change lands | Each save switches context first, then checks the record's scope and which update set captured it |
| Don't change other apps' files | Updates to records owned by a different scope are refused |
| Find conflicts early | The review shows other in-progress update sets that hold the same records |
| Trace work back to the story | Scrum tasks under the story, work notes naming the files built, and the story number in update set names and descriptions |
| Testable handover | A structured manual test plan on the testing task and the story |

The agent is also told to prefer configuration over code, use scoped APIs, avoid hard-coded sys_ids, use GlideAjax instead of synchronous client calls, use conditions instead of script where possible, and put side effects in after or async business rules.

---

## 6. How scope and update set switching works

ServiceNow's application picker and update set picker store your choices as user preferences:

| Preference | Value |
|---|---|
| `apps.current_app` | sys_id of the current application scope (`global` for global) |
| `sys_update_set` | sys_id of the current update set |
| `updateSetForScope<scope sys_id>` | the current update set for that particular scope |

Each REST request starts a new session, and a new session reads these preferences. So when the tools set them, later writes are created in that scope and captured in that update set. This is also why your own browser session follows along: after the agent switches, your pickers show the same scope and update set the next time the page loads. **If you work in the instance as the same user while the agent is building, you share one current update set.** Use a separate account for the agent, or check the pickers before you make changes yourself.

---

## 7. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| No `sn_dev_*` tools listed | You're connected to `/mcp` instead of `/mcp/dev`, or `rm_story` / `sys_update_set` aren't readable under `SN_ALLOWED_TABLES` |
| Only 3 `sn_dev_*` tools | Writes are off. Set `SN_READ_ONLY=false` and add `development` to `SN_WRITE_TOOLS`. |
| `Table "sys_user_preference" is not allowed` | Add it (and the other tables in section 1) to `SN_ALLOWED_TABLES` |
| `No update set is current for …` | Call `sn_dev_create_update_set` or `sn_dev_switch_context` first, or pass `update_set_sys_id` to the save |
| Warning `Captured in "…" instead of "…"` | The account's session used a different update set. Common causes: a business rule or ACL changes the current update set, or the user changed pickers in the browser at the same moment. Move the change with `sn_dev_move_updates`, then review again. |
| Warning `The record was created in <scope>, not …` | The account isn't allowed to create records in the target scope (check application access and developer roles), or the table doesn't allow records from other scopes to be created |
| `No customer update was found for this record` | Some tables capture changes under a different name (e.g. dictionary entries, choices). Check with `sn_dev_review_update_set`. |
| Scrum task type or state looks wrong | The tools match choice **labels** in `sys_choice` (Analysis/Coding/Documentation/Testing; Draft/Ready/Work in progress/Complete/Cancelled). If your instance has renamed them, the out-of-box values are used instead. Check with `sn_get_choices` on `rm_scrum_task`. |
| 403 errors | The account lacks the role or ACL for that table or scope; see the roles in section 1 |

---

## 8. Limits

- Deletes only for application files, one record per call, each captured in the update set.
- No ACLs (see above) and no Flow Designer flows: flows can't be built in a sensible way over the Table API.
- Only configuration (application files) is written. Data such as groups, group roles, locations or users is not captured in update sets, so the toolkit leaves it alone.
- Writes to the story are limited to work notes; the requirements stay as synced from production. Scrum tasks and work notes created in sub-prod are not sent back to production.
- Long text in tool results is cut short (8,000 characters for stories) to protect the agent's context.
- Every write is recorded in the audit log, with the record's sys_id and the **names** of the fields set, never their values.
