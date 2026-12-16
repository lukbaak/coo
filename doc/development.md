# Development notes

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

A later `submit_verdict` call replaces an earlier batched or premature verdict; only the final report from the verification pass is returned. A valid verdict ends the current turn while keeping the Verifier session warm for the next pass so review context stays available. A clean verdict from a Verifier session that never requested changes ends the loop; once that session has requested changes, a clean verdict triggers a fresh Verifier session so prior review context cannot mask defects in the new pass.

## Worker and task lifecycle

The warm Worker stays alive across follow-ups and is disposed on task end, branch rewind, and shutdown so its context cannot leak across branches or later turns. `session_start` keeps the coo tools active even when the current active-tool set omitted them because the extension is unusable without them. Clearing the active task ignores dispose errors because an unusable session only needs its reference cleared.
