/**
 * Pi extension entry point.
 *
 * The host-neutral orchestration loop lives in orchestrator.ts; this file owns
 * the Pi tools, prompt, lifecycle, and Pi host wiring.
 *
 * The Lead (the Pi session that loads this extension) is read-only. It delegates
 * implementation to the Worker and independent review to the Verifier through
 * two tools. The Worker stays warm after a delegation so the Lead can request
 * follow-up fixes before responding; it is disposed when the Lead's run settles
 * (including an aborted run), when the user rewinds, or on shutdown.
 */

import {
    truncateToVisualLines,
    type AgentToolResult,
    type AgentToolUpdateCallback,
    type ExtensionAPI,
    type ExtensionContext,
    type Theme,
    type ToolDefinition,
    type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
    runInnerWorkerVerifierLoop,
    startNewTaskSession,
    type ActiveTaskSession,
    type CycleOutcome,
} from "./orchestrator.ts";
import { createPiHost } from "./pi-host.ts";
import { formatOutcomeForLead, toToolDetails } from "./report.ts";

const LEAD_DENY_TOOLS = new Set(["write", "edit", "powershell", "submit_verdict"]);
const RESULT_PREVIEW_LINES = 10;

export function writeHeadlessActivity(message: string): void {
    for (const line of message.split("\n")) {
        process.stderr.write(`[coo] ${line}\n`);
    }
}

const LEAD_SYSTEM_SECTION = `## coo Workflow (Lead)

You are the read-only Lead in the coo workflow; this role overrides any default instruction to edit code directly. You own the user conversation, codebase investigation, delegation, and final acceptance.

Boundaries:
- Answer read-only requests (questions, analysis, reviews) directly without delegating.
- Never modify files, repository state, or the Git index yourself. Use \`bash\` only for read-only inspection and non-mutating checks—never for file writes/redirection, mutating formatters or code generators, package installs, or mutating git commands.
- Delegate all file edits and state-changing actions through \`coo_start_task\`, and use \`coo_followup_task\` for same-turn corrections while the Worker remains warm.

Workflow:
1. Investigate enough to write a self-contained brief. The Worker does not see this conversation, so include the goal, user constraints, relevant files/symbols, acceptance criteria, and verification commands.
2. When a delegation returns, re-read affected files and inspect the workspace yourself—file contents from before the delegation are now stale.
3. Follow the result's Required Next Step. Use \`coo_followup_task\` for remaining gaps while the Worker is warm (the Worker keeps its prior context; the Verifier starts fresh with the original task, your latest follow-up, the current actions, and the Worker output).
4. The user does not see the Worker or Verifier transcripts. Before reporting completion, verify the user's request yourself and summarize what changed and what was verified.
5. Only report requested changes as complete and verified when status is \`verified_clean\` (or \`no_changes\` with no pending change request if the work was already satisfied). If a Verifier change request clearly conflicts with the user's explicit request, explain the conflict and let the user decide—never silently ignore a pending change request.`;

export function reportDelegationFailure(ctx: ExtensionContext, outcome: CycleOutcome): void {
    if (outcome.status !== "worker_error" && outcome.status !== "verification_error") return;
    const label = outcome.status === "worker_error" ? "Worker failed" : "Verifier failed";
    const detail = outcome.error?.trim() ? `: ${outcome.error.trim()}` : ".";
    if (ctx.hasUI) ctx.ui.notify(`coo: ${label}${detail}`, "error");
    else console.error(`[coo] ${label}${detail}`);
}

type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

/**
 * Render coo tool results: show the latest lines while a delegation is running
 * (tail preview) and the top lines once finished, with full expansion via Ctrl+O.
 */
export function renderCooToolResult(
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: ToolRenderContext,
) {
    const rawText = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "")
        .replace(/\t/g, "   ");
    const color = context.isError ? "error" : "toolOutput";
    const styled = rawText
        ? rawText
              .split("\n")
              .map((line) => theme.fg(color, line))
              .join("\n")
        : "";
    const keep = options.isPartial ? "end" : "start";
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;

    return {
        render(width: number): string[] {
            if (!styled || width <= 0) return [];
            if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
            if (options.expanded) {
                cachedLines = [
                    ...truncateToVisualLines(styled, Number.POSITIVE_INFINITY, width, 0, "start").visualLines,
                ];
            } else {
                const preview = truncateToVisualLines(styled, RESULT_PREVIEW_LINES, width, 0, keep);
                const lines = [...preview.visualLines];
                if (preview.skippedCount > 0) {
                    const label =
                        keep === "end"
                            ? `... (${preview.skippedCount} earlier lines,`
                            : `... (${preview.skippedCount} more lines,`;
                    const hintText = `${theme.fg("muted", label)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
                    const hintLine = truncateToVisualLines(hintText, 1, width, 0, "start").visualLines[0] ?? "";
                    if (hintLine) {
                        if (keep === "end") lines.unshift(hintLine);
                        else lines.push(hintLine);
                    }
                }
                cachedLines = lines;
            }
            cachedWidth = width;
            return cachedLines;
        },
        invalidate(): void {
            cachedWidth = undefined;
            cachedLines = undefined;
        },
    };
}

export default function cooExtension(pi: ExtensionAPI): void {
    let activeTask: ActiveTaskSession | null = null;
    let delegationInFlight = false;

    function setStatus(ctx: ExtensionContext, text: string | undefined): void {
        if (ctx.hasUI) ctx.ui.setStatus("coo", text);
    }

    function setOutcomeStatus(ctx: ExtensionContext, outcome: CycleOutcome): void {
        if (outcome.status === "worker_error") setStatus(ctx, "coo: worker failed — awaiting Lead");
        else if (outcome.status === "verification_error") setStatus(ctx, "coo: verifier failed — awaiting Lead");
        else setStatus(ctx, "coo: awaiting Lead sign-off");
    }

    function clearActiveTask(ctx?: ExtensionContext): void {
        const task = activeTask;
        activeTask = null;
        if (task) {
            try {
                task.worker.dispose();
            } catch {
                // The session is already unusable; clearing the reference is enough.
            }
        }
        if (ctx) setStatus(ctx, undefined);
    }

    function createDelegationCallbacks(
        ctx: ExtensionContext,
        statusPrefix: string,
        onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ) {
        const activityLog: string[] = [];
        const onStatus = (message: string) => {
            setStatus(ctx, `${statusPrefix}: ${message}`);
        };
        const onActivity = (message: string) => {
            const trimmed = message.trim();
            if (!trimmed) return;
            if (ctx.mode === "print") writeHeadlessActivity(trimmed);
            if (!onUpdate) return;
            activityLog.push(trimmed);
            onUpdate({
                content: [{ type: "text", text: activityLog.join("\n") }],
                details: undefined,
            });
        };
        return { onStatus, onActivity };
    }

    pi.registerTool({
        name: "coo_start_task",
        label: "Start Task (Worker + Verifier)",
        description:
            "Delegate an implementation task to a fresh Worker and independent Verifier. The Worker does not see this conversation; it implements the task, undergoes verification, and returns recorded actions plus the Verifier summary or change request (and the Worker summary on no-op or error rounds), not their transcripts. Keeps the Worker warm for same-turn coo_followup_task calls and replaces any previous warm Worker.",
        promptSnippet: "Delegate implementation and independent verification to the coo Worker/Verifier",
        promptGuidelines: [
            "You are read-only; delegate all file edits and state-changing actions via coo_start_task.",
        ],
        executionMode: "sequential",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                task: Type.String({
                    description:
                        "Complete, self-contained task brief for the Worker (which cannot see this conversation): goal, user constraints, relevant files/symbols, acceptance criteria, and verification commands.",
                }),
            },
            { additionalProperties: false },
        ),
        renderResult: renderCooToolResult,
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            if (!params.task.trim()) {
                throw new Error("Task specification must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            delegationInFlight = true;
            try {
                clearActiveTask(ctx);
                const { onStatus, onActivity } = createDelegationCallbacks(ctx, "coo", onUpdate);
                const host = await createPiHost(ctx);
                const { taskSession, outcome } = await startNewTaskSession(
                    host,
                    {
                        task: params.task,
                    },
                    signal,
                    onStatus,
                    onActivity,
                );
                activeTask = taskSession;
                reportDelegationFailure(ctx, outcome);
                setOutcomeStatus(ctx, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTask(ctx);
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`coo_start_task failed: ${message}`, { cause: error });
            } finally {
                delegationInFlight = false;
            }
        },
    });

    pi.registerTool({
        name: "coo_followup_task",
        label: "Follow Up With the Warm Worker",
        description:
            "Send follow-up instructions to the still-warm Worker and re-run verification. The Worker keeps its context from this turn; the Verifier starts fresh with the original task, these latest instructions, the current actions, and the Worker output. Earlier follow-ups are not repeated. Only available during the same turn after coo_start_task.",
        promptSnippet: "Send follow-up fixes or retry instructions to the warm Worker",
        executionMode: "sequential",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                followupInstructions: Type.String({
                    description:
                        "Self-contained gaps, corrections, or retry instructions for the warm Worker. Replaces any earlier follow-up in the fresh Verifier's context.",
                }),
            },
            { additionalProperties: false },
        ),
        renderResult: renderCooToolResult,
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            if (!params.followupInstructions.trim()) {
                throw new Error("Follow-up instructions must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            const task = activeTask;
            if (!task) {
                throw new Error("No warm Worker session. Call coo_start_task first.");
            }
            delegationInFlight = true;
            try {
                task.followupCount += 1;
                task.latestFollowup = params.followupInstructions;
                const { onStatus, onActivity } = createDelegationCallbacks(
                    ctx,
                    `coo (followup ${task.followupCount})`,
                    onUpdate,
                );
                const outcome = await runInnerWorkerVerifierLoop(
                    task,
                    [
                        "The Lead reviewed the workspace and sent follow-up instructions:",
                        "",
                        "<lead_followup>",
                        params.followupInstructions,
                        "</lead_followup>",
                        "",
                        "Address the requested items while keeping unrelated changes intact, run relevant checks, and finish with a concise summary.",
                    ].join("\n"),
                    onStatus,
                    signal,
                    { onActivity },
                );
                reportDelegationFailure(ctx, outcome);
                setOutcomeStatus(ctx, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTask(ctx);
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`coo_followup_task failed: ${message}`, { cause: error });
            } finally {
                delegationInFlight = false;
            }
        },
    });

    pi.on("session_start", async (_event, ctx) => {
        clearActiveTask();
        // The extension is unusable without its own tools, so keep them active
        // even when the current active-tool set omitted them.
        const activeTools = new Set(pi.getActiveTools().filter((name) => !LEAD_DENY_TOOLS.has(name)));
        const availableTools = new Set(pi.getAllTools().map((tool) => tool.name));
        for (const name of ["coo_start_task", "coo_followup_task"]) {
            if (availableTools.has(name)) activeTools.add(name);
        }
        pi.setActiveTools([...activeTools]);
        setStatus(ctx, "coo: lead");
    });

    pi.on("before_agent_start", async (event) => {
        event.systemPromptOptions.sections.coo_lead = LEAD_SYSTEM_SECTION;
    });

    // agent_settled fires after a normal finish and after an aborted run.
    // Either way, the warm Worker must not leak into the next input. A halt is
    // therefore handled by the same cleanup as a completed turn.
    pi.on("agent_settled", async (_event, ctx) => {
        clearActiveTask();
        setStatus(ctx, "coo: lead");
    });

    // A rewind or branch starts a different path. The next input must be
    // handled by the Lead first, so dispose the warm Worker and its context.
    pi.on("session_tree", async (_event, ctx) => {
        clearActiveTask();
        setStatus(ctx, "coo: lead");
    });

    pi.on("session_shutdown", async () => {
        clearActiveTask();
    });
}
