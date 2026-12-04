# coo

A sequential three-agent workflow for Pi: a read-only Lead, an implementation Worker, and an independent Verifier.

## How it works

- The Lead is the Pi session that loads `src/index.ts`. It has every active Pi tool except `write`, `edit`, `powershell`, and `submit_verdict`; `coo_start_task` and `coo_followup_task` are always kept active. It is instructed to stay read-only.
- `coo_start_task` runs warm Worker/Verifier rounds. The task is the complete brief: include acceptance criteria, constraints, and relevant files. Follow-ups extend it.
- A cold Verifier pass receives the task, the Worker's actions so far, and the Worker's output; a warm follow-up receives only the new actions and output. A clean verdict from a session that has not requested changes ends the loop; after a clean following changes, a clean-slate Verifier pass runs.
- The Worker has all child-session tools except `coo_start_task`, `coo_followup_task`, `submit_verdict`, and `powershell`. It keeps context across rounds; `coo_followup_task` sends gaps and appends them to the task for the Verifier. The Lead can call it repeatedly during its turn; each call runs another inner loop. A round with no write/edit/bash actions is `no_changes` and returns the Worker's output to the Lead without invoking the Verifier. The inner loop is capped at twenty rounds.
- The Verifier has all child-session tools except `write`, `edit`, `powershell`, `coo_start_task`, and `coo_followup_task`, plus `submit_verdict`. It is read-only, may run tests and inspections, and verifies the work against the task and follow-ups.
- The Lead receives the consolidated action list and the Verifier's output, plus the Worker's output on `no_changes`. It remains responsible for final user-facing acceptance.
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
- `src/prompts.ts`: host-neutral Worker/Verifier system prompts.
- `src/report.ts`: host-neutral Lead-facing result formatting.
- `src/*.test.ts`: deterministic tests for the action journal, Pi tool-result recording, and inner loop.
- The loop, journal, prompts, and report are host-neutral; a DSH adapter can implement `AgentHost` with `ctx.subagents` without changing the loop.

## Notes

- The action journal records Worker write/edit paths and bash commands, not file contents or outputs. The Verifier and Lead use it as pointers to the current workspace.
- Task, Worker output, Verifier output, and issue text are passed in full. The action journal lists each distinct action; identical repeated actions keep only their latest occurrence.
- Worker and Verifier threshold compaction is silent unless it fails. Overflow compaction is warned and retried once; if it still cannot fit, the provider error fails the tool call.
- The journal records actions, not all effects; remote or opaque commands may change state outside it.
- There is no baseline diff; pre-existing changes in touched files may be reviewed with the new work.
- The Lead and Verifier have no `write`/`edit`/`powershell` tools and are prompted to stay read-only; this is not a bash sandbox. The Worker is the only agent with write tools.
- The Worker may use git when the task requires it; the user owns the repository and its history.
- The Verifier must call `submit_verdict`; a missing verdict is retried once in the same session. A persistent protocol failure fails the tool call; the Lead receives the error and decides what to do. Advisories do not send work back to the Worker.
- At `max_rounds_reached`, the Lead receives the latest Verifier output and blockers; those blockers were not sent back to the Worker. The Lead can continue with a follow-up.
- Only one delegation can run at a time; a concurrent `coo_start_task` or `coo_followup_task` call fails. Both tools run sequentially with sibling tool calls.
- There are no coo slash commands; interact with the Lead through normal prompts.
- A Verifier report is clean when it has no blocker issues; `submit_verdict` derives this from the issue severities.
- Worker and Verifier sessions use a fresh `ModelRuntime` built from disk. Runtime-only provider registrations or API keys applied to the Lead session are not inherited.
- Unit tests cover the controller; run a live `pnpm dev` session after changing the loop or verdict schema to validate provider behavior.
