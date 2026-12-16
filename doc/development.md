# Development notes

## Host-neutral orchestration

`src/orchestrator.ts`, `src/agent-host.ts`, and `src/report.ts` know only host-neutral contracts; the Pi adapter in `src/pi-host.ts` implements them, so another host such as a DSH adapter can implement the same contract with its subagent service. `src/index.ts` owns the Pi tools, system-prompt section, lifecycle hooks, and Pi host wiring.

## Subagent sessions

Worker and Verifier are separate in-process Pi sessions, each with its own context, settings, and in-memory session manager. Both disable extensions with `noExtensions: true` so they stay out of the shared cwd extension cache and do not create duplicate MCP or extension connections; inline factories register only the Verifier's `submit_verdict` tool and proxies for active non-builtin Lead tools. Skills and `AGENTS.md`/`CLAUDE.md` remain enabled so subagents see project context.

`projectTrusted` mirrors the Lead session's project trust so project settings and skills load in subagents too.

## Settings and compaction

Subagent sessions load disk settings so custom skill paths and compaction settings apply. Compaction is enabled explicitly, and overflow compaction is surfaced as a warning because earlier conversation details may have been summarized.

## Forwarded Lead tools

Forwarded tools are active, callable non-builtin Lead tools wrapped as subagent tool definitions that execute through the Lead's `ExtensionToolContext`. Proxies read a shared mutable handle instead of capturing a context so warm Worker proxies and fresh Verifier sessions always run against the currently active Lead tool-call context.

Result conversion preserves `outcome.isError` even when Pi sets it without `outcome.result.isError`, along with content, details, and structured content. It deliberately omits `usage` because `NestedToolCallRunner` already accounts it on the parent coo tool result, and omits `terminate` so forwarded tools cannot short-circuit Worker or Verifier turns.

## Action journal

The action journal deliberately stores only pointers — write/edit paths and bash commands — rather than diffs or outputs, and the Verifier reconstructs the actual changes from the workspace. Deduplication keeps the latest occurrence of each action while preserving the order of those latest occurrences, treats write and edit as distinct actions, and keys bash entries by command text. Journal formatting groups write/edit paths into an unordered list and bash commands into an ordered list, so file changes are scannable while command execution order remains visible.

## Live activity operation keys

Live activity derives a short deterministic SHA-256 key from Pi's `toolCallId` so tool start and finish lines can be correlated without maintaining state, and the key stays live-activity-only rather than being added to the action journal or report.

## Error tracking and failed prompts

Pi resolves `prompt()` after an error, so session error state is tracked from assistant `turn_end` outcomes and checked after each prompt; the last assistant text and whether an assistant turn occurred come from the same tracked turn state. Abort handling ignores `session.abort()` errors because the session may already have settled and the prompt call reports the outcome. A failed Worker prompt has no authoritative handoff summary, so partial current-run text is omitted for Lead inspection while actions recorded so far are kept. A Verifier protocol failure is treated as a delegation failure rather than a code defect.

## Verifier verdict and session lifecycle

A later `submit_verdict` call replaces an earlier batched or premature verdict; only the final report from the verification pass is returned. A valid verdict ends the current turn via `terminate: true` while keeping the Verifier session warm for the next pass. A clean verdict from a Verifier session that never requested changes ends the loop; once that session has requested changes, a clean verdict triggers a fresh Verifier session, which can itself request changes and trigger another fresh pass.

## Worker and task lifecycle

Initial no-change detection is based on recorded Worker actions, and the follow-up count is kept only for status display. The warm Worker stays alive across follow-ups and is disposed on `agent_settled` for both normal finishes and aborted runs, on `session_tree` rewind or branch, and on shutdown. `session_start` keeps the coo tools active even when the current active-tool set omitted them because the extension is unusable without them. Clearing the active task ignores dispose errors because an unusable session only needs its reference cleared.

## Lead tool result preview

While a delegation is running, coo tool results preview the latest lines so progress stays visible; once it finishes they preview the top lines so the status and first report sections stay visible. Full output is available by expanding (Ctrl+O), and truncated output includes a hint with the count of hidden lines.
