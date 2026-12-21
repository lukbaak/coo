# Development notes

## Context isolation

Obsolete or noisy context significantly degrades model intelligence, so `coo` splits work across three isolated contexts: the Lead keeps user alignment free of implementation details, the Worker absorbs exploration and edits within a single Lead turn before being disposed, and the Verifier reviews workspace state without Worker history or superseded briefs.

## Agent boundaries

The Lead and Verifier are kept read-only by prompt rules rather than a sandbox because the extension runs inside Pi without OS-level isolation. Scratch files are gitignored and excluded from repository state so temporary checks do not count as changes, while the Worker alone changes state, with Lead-initiated changes routed through `coo_delegate` and git history left to the user.

## Host-neutral orchestration

The orchestration loop, host contracts, and report stay host-neutral so another runtime adapter such as a DSH adapter can implement the same contract without coupling the loop to Pi.

## Subagent sessions

Worker and Verifier are separate in-process Pi sessions with independent context and in-memory session state so the Verifier does not inherit Worker history and subagent transcripts are not persisted separately. Both disable extensions with `noExtensions: true` so they stay out of the shared cwd extension cache and do not create duplicate MCP or extension connections. Skills and `AGENTS.md`/`CLAUDE.md` remain enabled so subagents see project context.

`projectTrusted` mirrors the Lead session's project trust so project settings and skills load in subagents too.

## Settings and compaction

Subagent sessions load disk settings so custom skill paths and compaction settings apply. Compaction is forced on and overflow compaction is surfaced as a warning because long sessions may otherwise exhaust their context window and summarized history may omit earlier details.

## Forwarded Lead tools

Proxies read a shared mutable handle instead of capturing a context so warm Worker proxies and fresh Verifier sessions always run against the currently active Lead tool-call context.

Result conversion preserves `outcome.isError` even when Pi sets it without `outcome.result.isError`. It deliberately omits `usage` because `NestedToolCallRunner` already accounts it on the parent coo tool result, and omits `terminate` so forwarded tools cannot short-circuit Worker or Verifier turns.

## Action journal

The action journal stores only pointers (write/edit paths and bash commands) rather than diffs or outputs so the Verifier reconstructs the actual changes from the workspace.

Deduplication hashes bash command text to fixed-size SHA-256 keys including the command length so potentially huge commands are not copied into full-length Set keys, accepting negligible collision risk.

## Live activity operation keys

Live activity derives a short deterministic SHA-256 key from Pi's `toolCallId` so tool start and finish lines can be correlated without maintaining state; the key stays live-activity-only rather than being added to the action journal or report because those contracts do not depend on Pi tool call IDs. Bash tool start lines include the complete command without truncation so live activity shows what is running; this accepts that commands may expose sensitive arguments in the activity stream.

## Live activity context usage

Context usage is sampled only at `turn_end`, `compaction_end`, and `agent_end` because Pi appends messages after dispatching `message_end` and `getContextUsage()` rebuilds the session projection, so sampling on message or tool events would report stale usage or repeat projection work; emitted lines are deduplicated against the last formatted snapshot so unchanged displayed context does not produce repeated lines.

## Error tracking and failed prompts

Pi resolves `prompt()` after an error, so callers inspect tracked assistant `turn_end` outcomes instead of relying on `prompt()` throwing. Abort handling ignores `session.abort()` errors because the session may already have settled and the prompt call reports the outcome. A failed Worker prompt has no authoritative handoff summary, so partial current-run text is omitted for Lead inspection while actions recorded so far are kept. A Verifier protocol failure is treated as a delegation failure rather than a code defect so malformed verdict output is not sent to Worker as review feedback.

## Verifier verdict and session lifecycle

A later `submit_verdict` call replaces an earlier batched or premature verdict so a premature call cannot pin the final report. A missing `submit_verdict` call triggers one recovery prompt so a Verifier that omitted the call can still deliver a structured review; a second miss is treated as a verification failure to avoid retrying indefinitely. A valid verdict ends the current turn while keeping the Verifier session warm for the next pass so review context stays available. A clean verdict from a Verifier session that never requested changes ends the loop; once that session has requested changes, a clean verdict triggers a fresh Verifier session so prior review context cannot mask defects in the new pass.

## Worker and task lifecycle

The warm Worker stays alive across follow-ups and is disposed on task end, branch rewind, and shutdown so its context cannot leak across branches or later turns. Exposing a single `coo_delegate` tool instead of separate start and continue tools avoids start/continue selection errors and matches the per-Lead-turn Worker lifecycle, trading away explicit mid-turn Worker restarts. `session_start` keeps `coo_delegate` active even when the current active-tool set omitted it because the extension is unusable without it. Clearing the active task ignores dispose errors because an unusable session only needs its reference cleared.

## Prompt design

The Lead always re-inspects state after every delegation even on `verified_clean` because the Verifier checks code quality and `<worker_task>` compliance without seeing the user conversation, whereas only the Lead can judge alignment with the user's request. `worker.txt` does not instruct the Worker to run checks so capable models decide what to check on their own. `coo_delegate` follow-up calls pass only the follow-up brief (not the original brief) to a fresh Verifier so follow-up verification stays focused on the current step without re-auditing earlier requirements.

Lead briefs state the desired outcome, scope, conversation context, and optional starting pointers rather than discoverable file lists, edit steps, or check commands because prescriptive briefs duplicate workspace context, risk stale directions from light Lead inspection, and turn Verifier review into checklist matching instead of outcome and code-quality verification.

The Lead asks the user to decide meaningful choices before delegating, while the Worker implements the best fit for the task and codebase when options arise mid-run because neither Worker nor Verifier can ask the user. The Verifier carries notable choices and alternatives into its `"clean"` summary because `formatOutcomeForLead` omits `Worker Output` on `verified_clean` to keep Lead context compact, and `worker.txt` notes that only the latest response is forwarded because a clean-slate confirmation Verifier receives only the final round's `<worker_output>`.

`verifier.txt` instructs the Verifier to inspect the workspace before weighing `<worker_output>`, trace effects into untouched callers, concurrent paths, and downstream consumers, and actively try to break assumptions rather than confirm only normal paths, because anchoring on the Worker's summary and diff hides cross-module and failure-mode defects.

## Verifier model override

The Verifier supports optional model and thinking-level overrides through `/coo-verifier-model` and `/coo-verifier-thinking`, `--coo-verifier-model` / `COO_VERIFIER_MODEL`, and `--coo-verifier-thinking` / `COO_VERIFIER_THINKING`, resolved via Pi's `resolveCliModel` so teams can pair a Worker with a stronger or decorrelated Verifier model without changing the Lead session's model. Resolution and credential checks fail fast before starting the Worker rather than silently falling back to the Lead's model, because silent fallback would hide a misconfiguration and defeat cross-model verification.

Slash-command selections are stored as tri-state overrides in `coo_verifier_config` custom session entries (`string` set, `null` explicitly reset to inherit Lead, omitted unchanged) so `/resume` and `/tree` restore branch-local choices and an explicit reset overrides startup flags or environment variables. `/coo-verifier-model` reuses Pi's `ModelSelectorComponent` in TUI mode (falling back to `ctx.ui.select` in non-TUI UI modes) for parity with `/model`, whereas `/coo-verifier-thinking` uses `ctx.ui.select` instead of `ThinkingSelectorComponent` so it can offer an explicit inherit option without Pi's main-session shortcut hints.
