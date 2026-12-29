# coo

A sequential multi-agent extension for [Pi](https://pi.dev) focused on context isolation and independent review.

`coo` separates user alignment, implementation, and review into isolated contexts arranged as nested `Lead - Worker - Reviewer` units. Reviewing in a separate context catches issues the working context may overlook, while final judgment stays with the layer that holds the full intent.

[Why coo](#why-coo) · [Architecture](#architecture) · [Quick start](#quick-start) · [Usage](#usage) · [Reviewer model and thinking](#reviewer-model-and-thinking) · [Boundaries and limits](#boundaries-and-limits)

## Why coo

`coo` is based on two working assumptions about how context affects LLM judgment:

- **Accumulated context creates blind spots:** As prior conversation and working history accumulate in a session, a model tends to anchor on its earlier framing. Giving a separate Reviewer its own context lets it inspect the resulting state without inheriting that history.
- **Isolated context is also incomplete:** A Reviewer does not see the full chain of reasoning behind earlier decisions, so it can miss nuance or misread intent. In `coo`, a Reviewer's feedback is input rather than the final word: the layer with the fuller context decides how to act on it and whether further changes are warranted.

This leads to different trade-offs from other common patterns:

- **Single-agent sessions** keep everything in one window, which is simple and fast for short tasks, while prior conversation and intermediate work accumulate together over longer sessions. `coo` trades extra latency and tokens for stricter context isolation.
- **Swarms and parallel agent teams** optimize for throughput across concurrent agents. `coo` stays strictly sequential and prioritizes review quality and coherence over parallelism.
- **Planner and executor pipelines** write a step-by-step plan up front for tighter control, though the plan can become outdated once implementation starts. `coo` leaves implementation choices to the Worker: the Lead states outcomes and constraints, and the Reviewer checks the actual resulting state rather than a plan checklist.

## Architecture

The three-role pattern (`Lead - Worker - Reviewer`) repeats across layers. One level up, `User - Lead - Response Reviewer` follows the same structure: you direct the Lead, the Lead executes behind the scenes (hiding its Worker and delegation Reviewer as a black box), and the Response Reviewer (`/coo-review`) independently reviews the result.

Each Reviewer operates on the context appropriate to its layer: the delegation Reviewer evaluates the Worker's actual changes against the Lead's brief, while the Response Reviewer evaluates the Lead's response and resulting state against your request.

![coo architecture](doc/architecture.png)

**Context lifespans:** The Lead persists across the conversation, the Worker lives for one Lead turn, each delegation Reviewer lives only for one delegated brief, and a Response Reviewer lasts for one review cycle.

**Shortcut paths (dashed arrows):** Review adds latency and token cost, so each layer includes a direct return path when review is unnecessary. At the delegation layer, review is skipped automatically when the Worker records no write, edit, or bash actions in its first pass, and read-only requests are answered directly by the Lead without delegating. At the user layer, normal turns return straight to you, and you invoke `/coo-review` only when a response warrants review.

**Clean-slate confirmation:** A Reviewer can also anchor on its own earlier review rounds. When a delegation Reviewer requests changes and later reports clean, `coo` runs a confirmation pass with a fresh Reviewer session before accepting the result.

Look at the dotted triangle at the top and the pattern gets suspiciously familiar: your manager hands you a brief, you become the Worker, and a human peer plays the Reviewer on your pull request. It is Leads, Workers, and Reviewers all the way up.

## Quick start

Requires [Pi](https://pi.dev) >= 1.9.0 and Node.js >= 22.19.

```sh
# Install from GitHub
pi install git:github.com/lukbaak/coo

# Or install from a local checkout
pi install ./path/to/coo

# Or try for one session without installing
pi -e ./src/index.ts
```

Restart Pi or run `/reload` after installing.

## Usage

### Everyday workflow

Talk to the Lead normally. It answers read-only questions directly, asks you to decide meaningful unresolved choices before delegating, and delegates state changes through `coo_delegate`.

Neither the Worker nor the delegation Reviewer sees your conversation with the Lead. When a delegation returns, the Lead inspects the relevant state itself and surfaces notable choices, alternatives, and anything left unverified.

### On-demand response review

Run `/coo-review [instructions]` whenever you want an independent check of a Lead response and the resulting state against your request.

- **Optional steering:** Pass instructions after `/coo-review` to focus or redirect a pass, for example `/coo-review review the earlier major response` when the latest turn was only a brief clarification.
- **Conversation history:** Each pass gives the Response Reviewer access to a temporary transcript of active-branch user and Lead messages, removed when the pass ends.
- **Explicit handoff control:** Normal turns never trigger a review. Every report is shown only to you, never enters the Lead's context unless you confirm sending it, and is saved in the session only on confirmed handoff.
- **Optional comment for the Lead:** When confirming a report, you can attach a one-line comment (press `c` in the report dialog) about how the Lead should interpret it; where the comment conflicts with the report, your comment takes precedence. The comment goes only to the Lead for that handoff, never to the Response Reviewer, and is saved alongside the report in session history.
- **Follow-up re-reviews:** After you confirm sending a report and the Lead responds, the same Response Reviewer session automatically re-reviews the Lead's latest response (without re-sending one-time steering instructions) and asks again whether to send it. The review cycle continues only while you keep confirming handoffs; a declined, canceled, or failed review, a new user message, or a session or branch change resets the review session.

## Reviewer model and thinking

You can run both Reviewer roles on a different model or thinking level from the Lead and Worker:

- **In session:** Run `/coo-reviewer-model` and `/coo-reviewer-thinking` (pass `reset`, `inherit`, or `default` to match the Lead again). Selections persist across `/resume` and `/tree`.
- **CLI flags:** Pass `--coo-reviewer-model <pattern>` (for example `provider/model` or `provider/model:thinking`) and `--coo-reviewer-thinking <level>`.
- **Environment variables:** Set `COO_REVIEWER_MODEL` and `COO_REVIEWER_THINKING`.

Overrides apply in order: slash commands, then CLI flags, then environment variables. A separate thinking setting overrides any `:thinking` suffix in the model pattern, and changes made mid-run take effect on the next Reviewer pass.

## Boundaries and limits

- **Prompt-enforced boundaries:** The read-only rules for Lead, delegation Reviewer, and Response Reviewer are prompt-enforced rather than OS-sandboxed. Temporary scratch files use `.agents/tmp/coo/lead/`, `.agents/tmp/coo/worker/`, and `.agents/tmp/coo/reviewer/`, while extension-managed action records use `.agents/tmp/coo/worker-actions/`.
- **Sequential execution and round cap:** Only one delegation or review runs at a time, and the Worker-Reviewer loop caps at 20 rounds. New user input aborts an in-flight `/coo-review` before starting the next Lead turn.
- **Review scope and live logs:** Delegation records written or edited file paths and executed bash commands in temporary action-record files (removed when the Lead turn ends) without capturing a pre-task baseline, so pre-existing edits in touched files may appear during review. Live activity logs full bash commands, which may expose sensitive arguments.
- **Subagent runtime:** All roles load skills and project context. Subagent sessions do not load extensions or MCP servers and do not inherit runtime-only provider registrations or API keys set on the Lead, while active Lead tools are forwarded to the Worker and delegation Reviewer.

## Development and license

- Setup, typecheck, and prompt generation commands are in [CONTRIBUTING.md](CONTRIBUTING.md).
- Design decisions and implementation trade-offs are in [doc/development.md](doc/development.md).
- Standalone reusable Pi skills included in this repository are in [skills/README.md](skills/README.md).

Licensed under the [MIT License](LICENSE).
