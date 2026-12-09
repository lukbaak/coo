# coo

A sequential three-agent workflow for Pi: a Lead that does not change application, repository, or system state, an implementation Worker, and an independent Verifier.

## How it works

- The Lead is the Pi session that loads `src/index.ts`. It has every active Pi tool except `powershell` and `submit_verdict`; `coo_start_task` and `coo_followup_task` are always kept active. It may write and run scratch checks only under `.agents/tmp/coo/lead/` and is otherwise read-only for application, repository, and system state.
- `coo_start_task` runs warm Worker/Verifier rounds. The task is the complete brief: include the goal, constraints, relevant context, and what must be true when done. A follow-up adds a new correction request for the warm Worker.
- A cold Verifier pass receives the initial task, the latest follow-up request when one exists, the current delegation's actions, and the Worker's output; a warm follow-up receives the new actions and output; a fresh pass receives the same brief, current actions, and Worker output. Earlier follow-up requests are not repeated. A clean verdict from a session that has not requested changes ends the loop; after a clean following changes, a clean-slate Verifier pass runs.
- The Worker has all child-session tools except `coo_start_task`, `coo_followup_task`, `submit_verdict`, and `powershell`. It keeps context across rounds; `coo_followup_task` sends gaps and replaces the Verifier's latest follow-up request. It may write temporary files only under `.agents/tmp/coo/worker/`. The Lead can call it repeatedly during its turn; each call runs another inner loop. A round with no write/edit/bash actions is `no_changes` and returns the Worker's output to the Lead without invoking the Verifier. The inner loop is capped at twenty rounds.
- The Verifier has all child-session tools except `powershell`, `coo_start_task`, and `coo_followup_task`, plus `submit_verdict`. It may write and run scratch checks only under `.agents/tmp/coo/verifier/` and is otherwise read-only for application, repository, and system state; it verifies the work against the task and latest follow-up.
- The Lead receives the actions from the current delegation and either the Verifier's summary or its pending change request, plus the Worker's output on `no_changes` or `max_rounds_reached`. Worker failures return the error and actions without a partial handoff. It remains responsible for deciding whether the user's request is satisfied, using status and Verifier feedback as input.
- The Worker is disposed when the Lead's run settles, when the user halts, when the user rewinds, when a new session starts, or when the extension shuts down.
- All three agents load skills and project context; the Worker and Verifier load no extensions, so no MCP.

## Interaction

- Give the Lead a normal prompt. It decides when to delegate.
- Halt with Pi's normal abort key. If a delegation is running, its abort cleanup disposes the Verifier and the Worker; otherwise `agent_settled` disposes the warm Worker. Either way, the next input is handled by the Lead.
- Rewind with Pi's session tree. `session_tree` disposes the warm Worker so the new branch starts with the Lead.

## Requirements

- Node.js >= 22.19.
- Pi >= 1.7.0.
- pnpm 12.25.1 is pinned in `package.json` via `packageManager`.

## Setup

```sh
pnpm install
pnpm typecheck
pnpm test
```

## Run

```sh
pnpm dev
```

This runs `pi -e ./src/index.ts`.

In Pi:

1. Ask the Lead for a change.
2. Watch the status bar for progress: Starting Worker, Verifier, awaiting Lead sign-off.
3. After the tool returns, the Lead inspects the affected files and workspace, verifies the user's request, and either responds or calls `coo_followup_task`.

## Layout

- `src/index.ts`: Pi extension entry, Lead tools, system-prompt section, and halt/rewind cleanup.
- `src/agent-host.ts`: host-neutral `AgentHost`, Worker, and Verifier contracts.
- `src/pi-host.ts`: Pi adapter for Worker/Verifier sessions, prompts, and the `submit_verdict` tool.
- `src/orchestrator.ts`: host-neutral Worker/Verifier inner loop and follow-up entry point.
- `src/action-journal.ts`: worker action types, formatting, and deduplication.
- `prompts/*.txt`: editable Lead, Worker, and Verifier system prompts; `src/prompts.generated.ts` is generated from them with `pnpm prompts:generate`.
- `scripts/generate-prompts.mjs`: embeds `prompts/*.txt` into `src/prompts.generated.ts`.
- `src/report.ts`: host-neutral Lead-facing result formatting.
- `src/*.test.ts`: deterministic tests for the action journal, Pi tool-result recording, and inner loop.
- The loop, journal, prompts, and report are host-neutral; a DSH adapter can implement `AgentHost` with `ctx.subagents` without changing the loop.

## Notes

- The action journal records Worker write/edit paths and bash commands, not file contents or outputs. Lead and Verifier scratch writes under `.agents/tmp/coo/` are not recorded; Worker scratch writes are recorded as Worker actions. The Verifier and Lead use it as pointers to the current workspace.
- While a delegation runs in interactive mode, phase updates, Worker/Verifier tool names, completed assistant messages, and Verifier verdicts append to the coo tool's partial output (showing the latest lines when collapsed and the full log when expanded); the final tool result remains the Lead report. In print mode (`pi -p`), the same activity is written to stderr with a `[coo]` prefix.
- Task, Worker output, Verifier summary, and Verifier change-request text are passed in full. The Verifier receives the current delegation's journal; the Lead receives the same actions. Identical repeated actions keep only their latest occurrence.
- Worker and Verifier threshold compaction is silent unless it fails. Overflow compaction is warned and retried once; compaction warnings are included in the Lead result. A Worker failure returns `worker_error` and a Verifier failure returns `verification_error`, both with the current actions; an unrecoverable host failure fails the tool call.
- The journal records actions, not all effects; remote or opaque commands may change state outside it.
- There is no baseline diff; pre-existing changes in touched files may be reviewed with the new work.
- The Lead and Verifier may write/edit only under `.agents/tmp/coo/lead/` and `.agents/tmp/coo/verifier/`; the Worker may use `.agents/tmp/coo/worker/` for temporary files and is the only agent that changes application files, installed packages, repository state, or system state. The scratch directories are gitignored. This is prompt-enforced, not a sandbox.
- The Worker may use git when the task requires it; the user owns the repository and its history.
- The Verifier must call `submit_verdict` with `verdict` (`"clean"` or `"changes_requested"`) and a non-empty `report`; a missing verdict is retried once in the same session. A Worker failure returns `worker_error`; a persistent Verifier failure, including a Verifier provider error, returns `verification_error`. Both notify the user (UI notification or stderr log), preserve the current actions, and leave the warm Worker available for the Lead to inspect, follow up, or report.
- A change request is sent to the Worker as an external review that may lack context; the Worker may reject it with an explanation. A request from a replacement Verifier session (such as a clean-slate confirmation pass or a post-review follow-up) is labeled as new. If the Worker records no write/edit/bash actions, its summary returns to the Lead without another Verifier pass.
- At `max_rounds_reached`, the Lead receives the latest Worker output, Verifier output, and pending change request; the request was not sent back to the Worker. The Lead can continue with a follow-up.
- Only one delegation can run at a time; a concurrent `coo_start_task` or `coo_followup_task` call fails. Both tools run sequentially with sibling tool calls.
- There are no coo slash commands; interact with the Lead through normal prompts.
- A Verifier report is clean when `submit_verdict` receives `verdict: "clean"`, which maps `report` to `summary`; `verdict: "changes_requested"` maps `report` to `changeRequest`.
- Worker and Verifier sessions use a fresh `ModelRuntime` built from disk. Runtime-only provider registrations or API keys applied to the Lead session are not inherited.
- Unit tests cover the controller; run a live `pnpm dev` session after changing the loop or verdict schema to validate provider behavior.
