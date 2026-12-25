# coo

A sequential three-agent workflow extension for [pi](https://pi.dev): a Lead that does not change application, repository, or system state, an implementation Worker, and an independent Reviewer.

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

Talk to the Lead normally; it delegates state changes through `coo_delegate`. Neither the Worker nor the Reviewer sees the user conversation, and each new Lead turn starts a fresh Worker.

When meaningful implementation choices are unresolved, the Lead asks you to decide before delegating. After a delegation, the Lead surfaces notable choices and alternatives so you can request follow-up changes.

## Response review

Run `/coo-review [instructions]` to start a review: an independent Response Reviewer runs one review pass of the latest Lead response against the current user request and relevant accessible state and returns a plain text review. Optional instructions after `/coo-review` focus or redirect that pass, for example `/coo-review review the earlier major response` to review an earlier major Lead response when the latest Lead response is only a short clarification; automatic re-reviews do not re-send those instructions. Each pass writes a sanitized JSON Lines transcript of the active-branch user and Lead text messages, one record per message, to a temporary file under `.agents/tmp/coo/reviewer/` so the Response Reviewer can check earlier conversation when needed, and removes the file when the pass ends. The first review and any manual re-review are user-triggered with `/coo-review`; normal user turns never trigger a review. Every review report, whether it reports issues or not, is shown to you without entering the Lead's context, is saved in the session only if you confirm sending it to the Lead, and requires your explicit confirmation before it is sent; no report is sent automatically.

When you confirm sending a report, the Lead receives it as a handoff and responds. When that Lead turn settles, the retained Response Reviewer session automatically reviews the latest Lead response and shows you the report for another send decision. Automatic re-review repeats only while you keep confirming handoffs; declining a report ends the cycle, and there is no round limit and no automatic Lead handoff.

The Response Reviewer keeps warm review context across reviews in the same user cycle; after a new user message, session start, tree navigation, or shutdown it starts over with the latest user request and Lead response, and after a declined, canceled, or aborted review it clears the retained session. A Reviewer model or thinking override change, or a change to the inherited Lead model or thinking level, updates the retained Response Reviewer session in place so its review context is preserved. `/coo-review [instructions]` starts the review without blocking the input loop in interactive and RPC modes and waits for the review to finish in print and JSON modes, and a genuinely new user input aborts an in-flight review, waits for its cleanup, and clears the retained session before the next Lead turn starts. A failed review reports the error and clears the retained session.

## Reviewer model and thinking

To run the Reviewer or Response Reviewer on a different model or thinking level from the Lead and Worker:

- In session, use `/coo-reviewer-model` and `/coo-reviewer-thinking`; pass `reset` or `inherit` to return to matching the Lead.
- On the command line, pass `--coo-reviewer-model <pattern>` (for example `provider/model` or `provider/model:thinking`) and `--coo-reviewer-thinking <level>`.
- In the environment, set `COO_REVIEWER_MODEL` and `COO_REVIEWER_THINKING`.

Slash-command selections persist across `/resume` and `/tree` and take precedence over CLI flags and environment variables; an explicit thinking override takes precedence over a `:thinking` suffix on the model pattern. You can change overrides while a delegation or review is running: the active run keeps its current settings, and the change applies to subsequent Reviewer runs, including follow-up `coo_delegate` calls in the same turn. Changing an override while a Response Reviewer session is retained updates that session's model and thinking level in place for the next review instead of starting a fresh session, keeping its retained review context.

## How it works

- The Lead owns the user conversation and final judgment, basing its judgment on the relevant accessible state (including state outside the workspace when applicable) rather than delegation reports alone.
- The Worker implements the task and follow-up requests, keeping context across rounds within a Lead turn; follow-up `coo_delegate` calls in the same turn reuse that Worker, replace the active brief, and use the current Reviewer override settings.
- The Reviewer independently reviews the Worker's result against the active brief and applicable project instructions, requesting fixes or returning a clean verdict. A clean verdict after the Reviewer has requested changes triggers a clean-slate confirmation pass.
- `/coo-review` and the automatic re-review after a confirmed review handoff run a separate Response Reviewer session that reviews the Lead's latest response against the user's request and relevant accessible state and returns a plain text review requiring your confirmation before forwarding; delegation Reviewer sessions, their verdict protocol, and delegation lifecycle are unchanged.
- The Lead, Worker, Reviewer, and Response Reviewer all load skills and project context. Subagent sessions do not load extensions or MCP servers, and active Lead tools are forwarded only to Worker and delegation Reviewer sessions.

## Boundaries

- The read-only boundary is prompt-enforced, not a sandbox. Lead scratch checks stay under `.agents/tmp/coo/lead/`, both Reviewer roles use `.agents/tmp/coo/reviewer/`, and the Worker uses `.agents/tmp/coo/worker/` for temporary files.
- The Worker may use git when the task requires it; the user owns the repository and its history.

## Limits

- Only one delegation runs at a time: concurrent `coo_delegate` calls fail, and `/coo-review` and automatic re-reviews warn or skip while a delegation or review is already running; `/coo-reviewer-*` changes made during active work apply to subsequent Reviewer runs, and new user input aborts an in-flight review.
- The Worker/Reviewer loop is capped at twenty rounds; at `max_rounds_reached`, the pending change request has not been sent back to the Worker.
- The action journal records actions, not all effects; there is no baseline diff, so pre-existing changes in touched files may be part of the review, and it stores no file contents or outputs.
- Live activity logs full bash commands without truncation, which may expose sensitive arguments.
- Subagent sessions and Reviewer model overrides use a fresh `ModelRuntime`, so runtime-only provider registrations or API keys applied to the Lead session are not inherited, though forwarded Lead tools still run in the Lead session's context.
- Worker and Reviewer failures preserve the current actions and notify the user.

## Development

Setup and development commands are in [CONTRIBUTING.md](CONTRIBUTING.md); design decisions and trade-offs are in [doc/development.md](doc/development.md). Reusable agent skills are in [skills/README.md](skills/README.md).
