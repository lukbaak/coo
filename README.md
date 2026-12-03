# coo

A sequential three-agent workflow for Pi: a read-only Lead, an implementation Worker, and an independent Verifier.

## How it works

- The Lead is the Pi session that loads `src/index.ts`. Its active tools are every registered tool except `write`, `edit`, and `submit_verdict`; this includes the read-only tools, bash, the coo tools, and any future extension or MCP tools. It is instructed to stay read-only and to use its tools only for inspection and tests.
- `coo_start_task` passes the Lead's task specification as the worker brief and runs warm Worker/Verifier rounds. The orchestrator records the Worker's write/edit paths and bash commands with exit status. A cold Verifier pass receives the deduplicated cumulative actions and the worker brief plus any follow-up requests as context, with an explicit note that they were written for the Worker and are not instructions to the Verifier; a warm follow-up receives only the new actions because it already has the brief and earlier review in context. The Verifier also receives the Worker's output as a self-report. It verifies that the work is complete and does not implement it. A clean verdict from a session that has never requested changes ends the loop. If the current Verifier session previously requested changes and later reports clean, a clean-slate Verifier session starts; that new session can request changes and trigger another fresh pass in turn.
- The Worker has all child-session tools except `coo_start_task`, `coo_followup_task`, and `submit_verdict`; it has no extension/MCP tools because child extensions are disabled. It keeps its context across rounds and follow-ups. `coo_followup_task` sends it exact gaps, appends the request to the worker brief for the Verifier, and re-runs the verifier loop; at most two Lead follow-ups are allowed. A round that records no write/edit/bash actions is reported as `no_changes` and returns the Worker's output to the Lead without invoking the Verifier. Exploratory bash actions still count as actions, so the Verifier may run to confirm that no state changed. The inner loop is capped at twenty rounds.
- The Verifier verifies the work against the task specification and follow-up requests, and inspects the current workspace with its own tools. Its tools are all child-session tools except `write`, `edit`, `coo_start_task`, and `coo_followup_task`, plus `submit_verdict`; it is instructed to stay read-only and may run tests, inspections, and skills. It has no MCP or extension tools. Intent-dependent concerns are advisory questions, not blockers.
- The Lead receives the deduplicated cumulative actions from all rounds plus the Verifier's output, and the Worker's output when no change was recorded. The Lead inspects the affected files and workspace itself and remains responsible for final user-facing acceptance.
- The Worker is disposed when the Lead's run settles, when the user halts, when the user rewinds, or when the extension shuts down.
- The Worker and the Verifier load skills and project context files but not other extensions, so neither creates MCP or extension connections. The Lead and the Verifier never receive each other's raw transcripts; the Lead gets the Verifier's verdict output, and the Verifier gets the Worker's current output.

## Interaction

- Give the Lead a normal prompt. It decides when to delegate.
- Halt with Pi's normal abort key. If a delegation is running, its abort cleanup disposes the Verifier and the Worker; otherwise `agent_settled` disposes the warm Worker. Either way, the next input is handled by the Lead.
- Rewind with Pi's session tree. `session_tree` disposes the warm Worker so the new branch starts with the Lead.

## Requirements

- Node.js >= 22.19.
- Pi >= 1.7.0.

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

- `src/index.ts`: Lead tools, system-prompt section, and halt/rewind cleanup.
- `src/orchestrator.ts`: Worker/Verifier inner loop and follow-up entry point.
- `src/subagent.ts`: Worker and Verifier sessions, the verifier prompt, and the `submit_verdict` tool.
- `src/action-journal.ts`: worker action types, formatting, and last-occurrence deduplication.
- `src/*.test.ts`: deterministic tests for the action journal, tool-result recording, and inner loop.

## Notes

- The action journal contains only `write`/`edit` paths and `bash` commands with exit status; it does not contain file contents or command output. Cold Verifier passes receive the deduplicated cumulative list; warm follow-ups receive only new actions. The Lead receives the deduplicated cumulative list across all rounds. Deduplication keeps the latest occurrence of each write/edit action (kind and path) and bash command, with the latest exit status.
- The journal records actions, not all effects. Opaque scripts and remote commands (`ssh`, `docker`, `kubectl`) may change state that neither the journal nor a workspace inspection can see; the Verifier is instructed to flag that uncertainty.
- There is no baseline diff. Pre-existing changes in touched files may be reviewed along with the new work; the Lead should judge whether those are in scope.
- The Lead and the Verifier have no `write`/`edit` tools and are prompted to stay read-only; this is a prompt and tool-set constraint, not a bash sandbox. The Worker is the only agent with write tools.
- The Worker may use git when the task requires it; the user owns the repository and its history.
- The Verifier sees the worker brief and follow-up requests on a cold pass, the action list (cumulative on a cold pass, new on a warm follow-up), and the Worker's output. The Lead sees the full deduplicated action list and the Verifier's output.
- The Verifier must call `submit_verdict`. A missing verdict is treated as a blocker.
- A blocker is a must-fix issue that sends the work back to the Worker. An advisory is a non-blocking concern or uncertainty that is reported to the Lead but does not trigger another round.
