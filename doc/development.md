# Development notes

## Context isolation

Obsolete or noisy context significantly degrades model intelligence, so `coo` splits work across isolated contexts: the Lead keeps user alignment free of implementation details, the Worker absorbs exploration and edits within a single Lead turn before being disposed, the Reviewer reviews the state the task affects without Worker history or superseded briefs, and the Response Reviewer keeps its own retained review context.

## Agent boundaries

The Lead and both Reviewer roles (the delegation Reviewer and the Response Reviewer) are kept read-only by prompt rules rather than a sandbox because the extension runs inside Pi without OS-level isolation. Scratch checks use `.agents/tmp/coo/` to keep temporary files separate from target files.

## Host-neutral orchestration

The orchestration loop, host contracts, and report stay host-neutral so another runtime adapter can implement the same contract without coupling the loop to Pi.

## Subagent sessions

Worker and both Reviewer roles (the delegation Reviewer and the Response Reviewer) are separate in-process Pi sessions with independent context and in-memory session state so subagent transcripts are not persisted separately. All subagent sessions disable extensions with `noExtensions: true` so they stay out of the shared cwd extension cache and do not create duplicate MCP or extension connections.

Subagent sessions load disk settings so custom skill paths and compaction settings apply. Compaction is forced on and overflow compaction is surfaced as a warning because long sessions may otherwise exhaust their context window and summarized history may omit earlier details. `projectTrusted` mirrors the Lead session's project trust so project settings and skills load in subagents too.

## Forwarded Lead tools

Proxies read a shared mutable handle instead of capturing a context so warm Worker proxies and fresh delegation Reviewer sessions always run against the currently active Lead tool-call context.

Result conversion preserves `outcome.isError` even when Pi sets it without `outcome.result.isError`. It deliberately omits `usage` because `NestedToolCallRunner` already accounts it on the parent coo tool result, and omits `terminate` so forwarded tools cannot short-circuit Worker or delegation Reviewer turns.

## Action journal

The action journal stores only pointers (write/edit paths and bash commands) rather than diffs or outputs so the Reviewer reconstructs the actual changes from the affected state. Bash commands are listed newest first so the Reviewer and Lead can stop reading once older commands are no longer needed.

Each `coo_delegate` call writes its action journal to a numbered file in a per-turn directory under `.agents/tmp/coo/worker-actions/` and passes that path to the Reviewer prompt, the Lead-facing result, and tool details instead of embedding the journal, so both roles can inspect the observable state first and consult the record only to confirm scope or investigate a concrete issue without carrying the journal in prompt or report context. Keeping the files in a dedicated directory separates extension-managed records from the Lead's writable scratch directory, and rotating a unique run identifier per Lead turn prevents numbered filenames from colliding across concurrent Pi sessions or aliasing earlier turns' paths in Lead history.

The files stay available across sequential `coo_delegate` calls within one Lead turn and are removed when the Lead run settles or during session lifecycle cleanup, because the Lead may still consult earlier records in the turn while old files should not leak across turns; failed or aborted calls keep their records tracked until that same cleanup rather than deleting them early.

Repeated write or edit paths are collapsed to one entry so the file list stays focused on where changes happened. Repeated bash commands are kept instead of collapsed because the journal is stored in a temporary file rather than embedded in prompts or reports, so preserving the full execution history does not enlarge them.

## Live activity

Live activity derives a short deterministic SHA-256 key from Pi's `toolCallId` so tool start and finish lines can be correlated without maintaining state; the key stays live-activity-only rather than being added to the action journal or report because those contracts do not depend on Pi tool call IDs. Bash tool start lines include the complete command so live activity shows what is running; this accepts that commands may expose sensitive arguments in the activity stream.

Context usage is sampled only at `turn_end`, `compaction_end`, and `agent_end` because Pi appends messages after dispatching `message_end` and `getContextUsage()` rebuilds the session projection, so sampling on message or tool events would report stale usage or repeat projection work.

## Error tracking and failed prompts

Pi resolves `prompt()` after an error, so callers inspect tracked assistant `turn_end` outcomes instead of relying on `prompt()` throwing. Abort handling ignores `session.abort()` errors because the session may already have settled and the prompt call reports the outcome. A failed Worker prompt has no authoritative handoff summary, so partial current-run text is omitted for Lead inspection while actions recorded so far are kept. A Reviewer protocol failure is treated as a delegation failure rather than a code defect so malformed verdict output is not sent to Worker as review feedback.

## Reviewer verdict and session lifecycle

A later `submit_verdict` call replaces an earlier batched or premature verdict so a premature call cannot pin the final report. A missing `submit_verdict` call triggers one recovery prompt so a Reviewer that omitted the call can still deliver a structured review; a second miss is treated as a review failure to avoid retrying indefinitely. A valid verdict ends the current turn while keeping the Reviewer session warm for the next pass so review context stays available. A clean verdict from a Reviewer session that never requested changes ends the loop; once that session has requested changes, a clean verdict triggers a fresh Reviewer session so prior review context cannot mask defects in the new pass.

## Worker and task lifecycle

The warm Worker stays alive across follow-ups and is disposed on task end, branch rewind, and shutdown so its context cannot leak across branches or later turns. Worker reuse stays hidden from the Lead while `lead.txt` requires every brief to stand on its own, because a follow-up call always runs a fresh Reviewer and relying on Worker memory would starve that Reviewer of task requirements or break across Worker resets. Exposing a single `coo_delegate` tool instead of separate start and continue tools avoids start/continue selection errors and matches the per-Lead-turn Worker lifecycle, trading away explicit mid-turn Worker restarts. `session_start` keeps `coo_delegate` active even when the current active-tool set omitted it because the extension is unusable without it. Clearing the active task ignores dispose errors because an unusable session only needs its reference cleared.

## Prompt design

The Lead judges from the relevant state it can access (including state outside the workspace when applicable) rather than relying only on delegation status and reports, including on `reviewed_clean`, because only the Lead sees the user conversation and can confirm alignment with the user's request, whereas the Reviewer judges the resulting state against the brief, project instructions, and quality expectations. `worker.txt` does not instruct the Worker to run checks so capable models decide what to check on their own. `coo_delegate` follow-up calls pass only the follow-up brief (not the original brief) to a fresh Reviewer so follow-up review stays focused on the current step without re-auditing earlier requirements.

`lead.txt` scopes the non-prescription guardrail to briefs rather than the Lead's own state inspection: briefs stay focused on the goal, outcome, scope, and conversation-only context while leaving design choices to the Worker unless required, because prescriptive file inventories, design choices, implementation steps, and check commands duplicate what the Worker can discover, risk stale directions, and turn unverified Lead assumptions into `<worker_task>` requirements that block the Reviewer from challenging an unnecessarily complex approach. `lead.txt` also prefers splitting unrelated changes or large multi-part work into sequential `coo_delegate` calls while keeping cohesive changes together, because each call runs a fresh Reviewer scoped to its brief, whereas bundling everything into one call dilutes review and over-splitting cohesive work adds loop overhead and micromanagement.

`reviewer.txt` splits concrete blocking defects (such as unnecessary complexity when a clearly simpler or more pragmatic approach fits, or missed cleanup within scope) from non-blocking findings reported on `"clean"` to the Lead, while keeping preferences among reasonable options out of `"changes_requested"`: that boundary avoids ping-pong churn with the clean-slate confirmation Reviewer while giving borderline improvements and cleanup opportunities an explicit channel to the Lead, who holds user intent and can decide whether to follow up or surface them to the user.

The Lead resolves meaningful choices with the user before delegating while the Worker makes reasonable task-scoped choices on its own, because neither Worker nor Reviewer can ask the user. Irreversible state changes are an exception: `worker.txt` skips irreversible changes that the brief does not clearly require and `reviewer.txt` avoids requesting them, because the Lead can follow up if an irreversible change was intended whereas an unintended one cannot be undone. Because `formatOutcomeForLead` omits `Worker Output` on `reviewed_clean` to keep Lead context compact and a clean-slate confirmation Reviewer sees only the final round's `<worker_output>`, `worker.txt` and `reviewer.txt` explicitly route notable choices, alternatives, skipped actions, and anything left unverified through the Worker's latest response and the Reviewer's clean report to the Lead.

Reviewer assessment relies on the relevant state the task affects, including state outside the workspace when applicable, rather than the Worker's output and action record because anchoring on the implementation's framing hides cross-module, concurrency, and failure-mode defects. `reviewer.txt` and `lead.txt` both direct inspection of the observable state before reading the action record whenever possible and limit later consultation to confirming scope or investigating a concrete issue, because reading recorded pointers first anchors inspection on what the Worker chose to touch and can hide unlisted side effects.

Role prompts focus on identity, boundaries, context, and communication contracts rather than task methods, checklists, or next actions because capable models choose how to act from those constraints and prescribed steps can duplicate or conflict with the task. Runtime messages pair each tagged payload with one concise task-purpose sentence because the tag or label alone leaves the expected action implicit, while keeping the sentence non-restrictive so the agent retains freedom in how to act.

## Reviewer model override

Both Reviewer roles support optional model and thinking-level overrides so review can run on a stronger or decorrelated model without changing the Lead session's model. Overrides resolve and check credentials before starting the Worker instead of silently falling back to the Lead model, because silent fallback would hide a misconfiguration and defeat cross-model review.

Slash-command selections persist as tri-state `coo_reviewer_config` custom session entries so `/resume` and `/tree` restore branch-local choices and an explicit reset overrides startup flags or environment variables. `/coo-reviewer-thinking` uses `commandContext.ui.select` instead of `ThinkingSelectorComponent` so it can offer an explicit inherit row and bare level names without model-specific token estimates or main-session shortcut hints.

The Reviewer model and thinking commands accept changes while a delegation or review is running, matching Pi's `/model` and `/thinking`, because a user may want to adjust the next Reviewer run without waiting for the current one. Active work keeps the settings it started with, and persistence updates the idle footer status only when no delegation or review is in flight and the Lead is idle so active statuses such as sign-off wait survive until `agent_settled` restores idle status.

A follow-up `coo_delegate` call creates a fresh Pi host and Reviewer factory from the current overrides while reusing the warm Worker, because the initial host captured its reviewer settings when the first delegation began; the fresh host receives the current tool context so forwarded Lead tools keep resolving the active Lead call.

## Response review

`prompts/response_reviewer.txt` and its session are separate from the delegation Reviewer because the Response Reviewer reviews an agent response and the resulting state, including state outside the workspace, against the user's request rather than a Worker result against a brief, its review is shown to the user rather than consumed by the Worker, and the two reviewer contexts must not mix; it still shares the Reviewer session setup and model/thinking override resolution.

The review is advisory plain text shown to the user and forwarded to the Lead only after explicit confirmation, with no automatic handoff or round limit, because the user decides whether a review should change the Lead's behavior; automatic re-review runs only after a confirmed handoff so reviews cannot multiply without user consent.

Each review pass writes a temporary sanitized JSON Lines transcript under `.agents/tmp/coo/reviewer/` containing only active-branch user and Lead text messages, one record per message and without clipping, so earlier context stays lossless without crowding the review with raw session noise. The prompt passes the path on a plain `Conversation transcript:` line instead of embedding the transcript to avoid prompt bloat while letting the reviewer read it only when earlier context matters; each pass uses a unique filename to avoid clobbering unrelated scratch files or concurrent sessions and removes the file when the pass ends, including on failures and aborts.

The confirmed handoff is a `custom_message` with the `coo_response_reviewer_handoff` type rather than a text-marked user message because custom messages convert to user-role context for the Lead, let the live guards recognize coo's own handoff structurally without firing or spoofing the `input` event, and keep every real user input resetting review state.

The retained session stays warm across repeated reviews in one user cycle because earlier review findings and observed state remain useful when follow-up prompts carry only the latest response; it resets on new user input, session start, tree navigation, shutdown, failed reviews, and rejected, canceled, aborted, or unconfirmed reviews so context cannot leak across branches, requests, failed attempts, or unconfirmed reviews.

Review reports are displayed in a full-screen scrollable TUI overlay instead of a bounded centered dialog because underlying TUI text around a smaller dialog competes with the report and makes long reports harder to read; other UI modes fall back to a transient widget, and reports are appended to the session only after the user confirms sending them to the Lead, which keeps rejected, canceled, and aborted reviews out of the session log and makes the confirmed handoff the only persistence point.

Reviewer model or thinking overrides, and inherited Lead model or thinking changes, update the retained session in place instead of restarting it because discarding the transcript would lose review context; if the host cannot apply the new selection, the session is cleared and the review fails so stale settings are never used silently.

The `/coo-review` command starts the review pass without awaiting completion in interactive and RPC modes so Pi's input loop stays free while a manual review runs, while print and JSON modes await the review pass so the report is emitted before Pi disposes the runtime and emits `session_shutdown`. An in-flight review is aborted and awaited before a new Lead turn or reset proceeds because review and Lead turns must stay sequential and an aborted review must not report failure or hand off a canceled report.

`/coo-review` accepts optional free-text instructions carried in an optional `<review_instructions>` prompt tag, trimmed but otherwise unchanged, so the user can focus or redirect a pass without the extension rewriting the request, including asking the Response Reviewer to review an earlier major Lead response when the latest Lead response is only a short clarification. The tag is omitted when instructions are empty and is not re-sent on automatic follow-up re-reviews because the retained session already holds the initial instructions and re-sending a one-time target redirect would conflict with evaluating the Lead's new follow-up response.

The optional user comment is separate from `<review_instructions>` because review instructions steer the Response Reviewer during a pass, while the user comment is a one-time note to guide how the Lead interprets the report. The handoff states that the user comment takes precedence over the reviewer report where they conflict because the report is advisory input for the user while the comment is the user's own direction to the Lead. It is stored with the report entry so session history shows the user's framing beside the report it accompanied. The TUI comment editor embeds Pi's `Input` component instead of maintaining a custom editor so cursor movement, grapheme handling, undo, and bracketed paste follow Pi's editor behavior, while keeping the comment single-line because a multi-line editor is disproportionate for an optional note. In the TUI report dialog, dispatch and cancellation use explicit lowercase `y` and `n` keys so editing keys or stray input cannot trigger an unintended send.

## Package manager pinning

`packageManager` pins pnpm for development tooling without `devEngines.packageManager`, because Pi installs git packages with npm and npm rejects packages whose developer engine requires another package manager with `EBADDEVENGINES`.
