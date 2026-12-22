# coo

A sequential three-agent workflow extension for [pi](https://pi.dev): a Lead that does not change application, repository, or system state, an implementation Worker, and an independent Verifier.

## Install

Requires Pi >= 1.9.0 and Node >= 22.19.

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

Talk to the Lead normally; it delegates state changes through `coo_delegate`. Neither the Worker nor the Verifier sees the user conversation, and each new Lead turn starts a fresh Worker.

When meaningful implementation choices are unresolved, the Lead asks you to decide before delegating. After a delegation, the Lead surfaces notable choices and alternatives so you can request follow-up changes.

## Lead-Verifier review

Run `/coo-review` to start a review: an independent Lead-Verifier runs one review pass of the latest Lead response against the current user request and workspace and returns a plain text review. The first review and any manual re-review are user-triggered with `/coo-review`; normal user turns never trigger a review. Every review report, whether it reports issues or not, is shown to you without entering the Lead's context and requires your explicit confirmation before it is sent to the Lead; no report is sent automatically.

When you confirm sending a report, the Lead receives it as a handoff and responds. When that Lead turn settles, the retained Lead-Verifier session automatically reviews the latest Lead response and shows you the report for another send decision. Automatic re-review repeats only while you keep confirming handoffs; declining a report ends the cycle, and there is no round limit and no automatic Lead handoff.

The Lead-Verifier keeps warm review context across reviews in the same user cycle and starts over with the latest user request and Lead response after a new user message, session start, tree navigation, or shutdown. A Verifier model or thinking override change, or a change to the inherited Lead model or thinking level, updates the retained Lead-Verifier session in place so its review context is preserved. A genuinely new user input aborts an in-flight review, waits for its cleanup, and clears the retained session before the next Lead turn starts. A failed review reports the error and clears the retained session.

## Verifier model and thinking

To run the Verifier or Lead-Verifier on a different model or thinking level from the Lead and Worker:

- In session, use `/coo-verifier-model` and `/coo-verifier-thinking`; pass `reset` or `inherit` to return to matching the Lead.
- On the command line, pass `--coo-verifier-model <pattern>` (for example `provider/model` or `provider/model:thinking`) and `--coo-verifier-thinking <level>`.
- In the environment, set `COO_VERIFIER_MODEL` and `COO_VERIFIER_THINKING`.

Slash-command selections persist across `/resume` and `/tree` and take precedence over CLI flags and environment variables; an explicit thinking override takes precedence over a `:thinking` suffix on the model pattern. Changing an override while a Lead-Verifier session is retained updates that session's model and thinking level in place for the next review instead of starting a fresh session, keeping its retained review context.

## How it works

- The Lead owns the user conversation and final judgment and re-inspects the workspace and other state after each delegation.
- The Worker implements the task and follow-up requests, keeping context across rounds within a Lead turn; follow-up `coo_delegate` calls in the same turn reuse that Worker and replace the active brief.
- The Verifier independently reviews the Worker's result against the active brief and applicable project instructions, requesting fixes or returning a clean verdict. A clean verdict after changes triggers a clean-slate confirmation pass.
- `/coo-review` and the automatic re-review after a confirmed review handoff run a separate Lead-Verifier session that reviews the Lead's latest response against the user's request and the workspace and returns a plain text review requiring your confirmation before forwarding; Worker-Verifier sessions, their verdict protocol, and delegation lifecycle are unchanged.
- All three agents load skills and project context. Worker and Verifier sessions do not load extensions or MCP servers, while active Lead tools are forwarded to them.

## Boundaries

- The read-only boundary is prompt-enforced, not a sandbox. Lead and Verifier scratch checks stay under `.agents/tmp/coo/lead/` and `.agents/tmp/coo/verifier/`; the Worker uses `.agents/tmp/coo/worker/` for temporary files.
- The Worker may use git when the task requires it; the user owns the repository and its history.

## Limits

- Only one delegation runs at a time: concurrent `coo_delegate` calls fail, and `/coo-review`, automatic re-reviews, and `/coo-verifier-*` commands warn or skip while a delegation or review is already running; new user input aborts an in-flight review.
- The Worker/Verifier loop is capped at twenty rounds; at `max_rounds_reached`, the pending change request has not been sent back to the Worker.
- The action journal records actions, not all effects; there is no baseline diff, so pre-existing changes in touched files may be part of the review, and it stores no file contents or outputs.
- Live activity logs full bash commands without truncation, which may expose sensitive arguments.
- Subagent sessions and Verifier model overrides use a fresh `ModelRuntime`, so runtime-only provider registrations or API keys applied to the Lead session are not inherited, though forwarded Lead tools still run in the Lead session's context.
- Worker and Verifier failures preserve the current actions and notify the user.

## Development

Setup and development commands are in [CONTRIBUTING.md](CONTRIBUTING.md); design decisions and trade-offs are in [doc/development.md](doc/development.md). Reusable agent skills are in [skills/README.md](skills/README.md).
