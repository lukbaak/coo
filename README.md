# coo

A sequential three-agent workflow extension for [pi](https://pi.dev): a Lead that does not change application, repository, or system state, an implementation Worker, and an independent Verifier.

## Install

Requires Pi >= 1.7.0 and Node >= 22.19.

```sh
# from GitHub
pi install git:github.com/lukbaak/coo

# from a local checkout
pi install ./path/to/coo

# try for one session without installing
pi -e ./src/index.ts
```

Restart Pi or run `/reload` after installing.

## Usage

Talk to the Lead normally; the Lead handles read-only requests itself and delegates state changes through `coo_start_task` and `coo_continue_task`. Neither the Worker nor the Verifier sees the user conversation. There are no coo slash commands.

When meaningful implementation choices are unresolved, the Lead asks you to decide before delegating. After a delegation, the Lead surfaces notable choices and alternatives so you can request follow-up changes.

## How it works

- The Lead owns the user conversation and final judgment, re-inspects the workspace and other state after each delegation, and surfaces notable choices and alternatives to the user.
- The Worker implements the task and follow-up requests and keeps context across rounds. `coo_continue_task` sends a follow-up brief that replaces the active brief; an initial round with no write, edit, or bash actions is `no_changes`, and when multiple reasonable options exist, the Worker implements the best fit for the task and codebase and records the chosen option and alternatives in its latest response.
- The Verifier independently reviews the Worker's result against the active brief and applicable project instructions, then requests fixes or returns a clean verdict. A clean verdict after changes triggers a clean-slate confirmation pass; the Verifier accepts sound choices among reasonable options and carries notable choices, alternatives, and other observations into its clean report for the Lead.
- All three agents load skills and project context. The Worker and Verifier run with `noExtensions: true`, so extensions and MCP servers are not loaded per subagent, and active callable non-builtin Lead tools are forwarded to both through the Lead session's tool pipeline.

## Boundaries

- The Lead and Verifier do not change application, repository, or system state; only the Worker changes state, and all Lead state changes go through the coo tools.
- This boundary is prompt-enforced, not a sandbox. Lead and Verifier scratch checks stay under `.agents/tmp/coo/lead/` and `.agents/tmp/coo/verifier/`; the Worker uses `.agents/tmp/coo/worker/` for temporary files.
- The Worker may use git when the task requires it; the user owns the repository and its history.

## Limits

- Only one delegation can run at a time; concurrent `coo_start_task` or `coo_continue_task` calls fail.
- The Worker/Verifier loop is capped at twenty rounds. A Verifier change request is an external review that the Worker may reject with an explanation, which returns to the Verifier for re-evaluation; at `max_rounds_reached`, the pending change request has not been sent back to the Worker.
- The action journal records actions, not all effects; there is no baseline diff, so pre-existing changes in touched files may be part of the review, and it stores no file contents or outputs.
- Live activity prefixes Worker and Verifier tool events with local `HH:MM:SS` timestamps and short operation keys, logs full bash commands on tool start (which may contain sensitive arguments), includes completion durations, and emits context-usage updates formatted as `<percent>/<max tokens>` when usage changes.
- Worker and Verifier sessions use a fresh `ModelRuntime`, so runtime-only provider registrations or API keys applied to the Lead session are not inherited, though forwarded Lead tools still run in the Lead session's context.
- Worker and Verifier failures preserve the current actions and notify the user.

## Development

Setup and development commands are in [CONTRIBUTING.md](CONTRIBUTING.md); design decisions and trade-offs are in [doc/development.md](doc/development.md).
