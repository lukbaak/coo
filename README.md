# coo

A sequential three-agent workflow for Pi: a Lead that does not change application, repository, or system state, an implementation Worker, and an independent Verifier.

## How it works

- The Lead is the Pi session that loads `src/index.ts`. It owns the user conversation and final judgment, asks the user to decide meaningful choices before delegating, delegates work through `coo_start_task` and `coo_continue_task`, re-inspects the workspace and other state after a delegation, and surfaces notable choices and alternatives to the user. Neither the Worker nor the Verifier sees the user conversation; each brief states the goal and any user-specific context or constraints without relying on chat history.
- The Worker implements the task and follow-up requests. It keeps context across rounds; `coo_continue_task` sends a follow-up brief that replaces the active brief for verification. An initial round with no write/edit/bash actions is `no_changes`; once review starts, Worker replies always return to the Verifier until clean or the twenty-round cap. When multiple reasonable options exist, it implements the best fit for the task and codebase and records the chosen option and alternatives in its latest response.
- The Verifier independently reviews the Worker's result against the active brief and applicable project instructions. A cold pass receives the active brief, recorded actions, and the Worker's output; a warm pass receives that round's recorded actions and output. A clean verdict from a session that has not requested changes ends the loop; a clean verdict after changes triggers a clean-slate confirmation pass. It accepts sound choices among reasonable options and carries notable choices, alternatives, and other observations into its clean report for the Lead.
- The Lead receives the current delegation's actions and either the Verifier's summary or pending change request, plus the Worker's output on `no_changes`, `max_rounds_reached`, or `verification_error`. The Lead decides whether the user's request is satisfied.
- All three agents load skills and project context; the Worker and Verifier run with `noExtensions: true` (so extensions and MCP servers are not loaded per subagent), and active callable non-builtin Lead tools are forwarded to both Worker and Verifier through the Lead session's tool pipeline.

## Boundaries

- Application, repository, or system state covers application files, repository state, installed packages, services, databases, processes, configuration, and other state the application or its environment depends on.
- The Lead and Verifier do not change application, repository, or system state. They may create, edit, and run scratch checks only under `.agents/tmp/coo/lead/` and `.agents/tmp/coo/verifier/`. The Worker uses `.agents/tmp/coo/worker/` for temporary files.
- The Worker is the only agent that changes application, repository, or system state. All Lead state changes go through the coo tools.
- Scratch files under `.agents/tmp/coo/` are not application, repository, or system state. The directories are gitignored. This boundary is prompt-enforced, not a sandbox.
- The action journal records Worker write/edit paths and bash commands, not file contents or outputs. Lead and Verifier scratch writes are not recorded; Worker scratch writes are recorded as Worker actions.
- The Worker may use git when the task requires it; the user owns the repository and its history.

## Layout

- `src/index.ts`: Pi extension entry, Lead tools, system-prompt section, and lifecycle cleanup.
- `src/agent-host.ts`: host-neutral `AgentHost`, Worker, and Verifier contracts.
- `src/pi-host.ts`: Pi adapter for Worker/Verifier sessions, prompts, forwarded Lead tool proxies, and the `submit_verdict` tool.
- `src/orchestrator.ts`: host-neutral Worker/Verifier inner loop and follow-up entry point.
- `src/action-journal.ts`: Worker action types, formatting, and deduplication.
- `prompts/*.txt`: editable prompt sources; `src/prompts.generated.ts` is generated and re-exported by `src/prompts.ts`.
- `src/report.ts`: host-neutral Lead-facing result formatting.
- `scripts/generate-prompts.mjs`: embeds `prompts/*.txt` into `src/prompts.generated.ts`.
- `doc/development.md`: design decisions, trade-offs, and context that naming and code cannot express.

## Limits

- Only one delegation can run at a time; concurrent `coo_start_task` or `coo_continue_task` calls fail. There are no coo slash commands.
- A Verifier change request is an external review; the Worker may reject it with an explanation, which goes back to the Verifier for re-evaluation. At `max_rounds_reached`, the pending request has not been sent back to the Worker.
- The journal records actions, not all effects. There is no baseline diff; pre-existing changes in touched files may be part of the review.
- Live activity prefixes Worker and Verifier tool start and completion events with local `HH:MM:SS` timestamps, places a short operation key derived from the tool call ID between the timestamp and agent name so start and completion lines can be correlated, includes tool completion durations, logs full bash commands on tool start (commands may contain sensitive arguments), and emits context-usage updates formatted as `<percent>/<max tokens>` when usage changes.
- Worker and Verifier sessions use a fresh `ModelRuntime` for their own model calls; runtime-only provider registrations or API keys applied to the Lead session are not inherited, though forwarded Lead tools still run in the Lead session's context.
- The Verifier must call `submit_verdict` with `verdict` and a non-empty `report`; a missing verdict is retried once. Worker and Verifier failures preserve the current actions and notify the user.

Development setup and commands are in [CONTRIBUTING.md](CONTRIBUTING.md).
