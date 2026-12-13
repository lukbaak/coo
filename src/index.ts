/**
 * Pi extension entry point.
 *
 * The host-neutral orchestration loop lives in orchestrator.ts; this file owns
 * the Pi tools, prompt, lifecycle, and Pi host wiring.
 *
 * The Lead (the Pi session that loads this extension) does not change
 * application, repository, or system state, but may write and run scratch
 * checks. It delegates application, repository, and system state changes to
 * the Worker and independent review to the Verifier through two tools. The
 * Worker stays warm after a delegation so the Lead can request follow-up
 * fixes before responding; it is disposed when the Lead's run settles
 * (including an aborted run), when the user rewinds, or on shutdown.
 */

import {
    truncateToVisualLines,
    type AgentToolResult,
    type AgentToolUpdateCallback,
    type ExtensionAPI,
    type ExtensionContext,
    type ExtensionToolContext,
    type Theme,
    type ToolDefinition,
    type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
    followupTaskSession,
    startNewTaskSession,
    type ActiveTaskSession,
    type CycleOutcome,
} from "./orchestrator.ts";
import { createPiHost } from "./pi-host.ts";
import { LEAD_SYSTEM_SECTION } from "./prompts.ts";
import { formatOutcomeForLead, toToolDetails } from "./report.ts";

const LEAD_DENY_TOOLS = new Set(["powershell", "submit_verdict"]);
const RESULT_PREVIEW_LINES = 10;

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function writeHeadlessActivity(message: string): void {
    for (const line of message.split("\n")) {
        process.stderr.write(`[coo] ${line}\n`);
    }
}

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
    // Shared mutable handle so warm Worker proxies and fresh Verifiers always
    // execute forwarded tools against the currently active Lead tool call ctx.
    let activeToolContext: { current: ExtensionToolContext | undefined } | null = null;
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
        const toolContext = activeToolContext;
        activeTask = null;
        activeToolContext = null;
        if (toolContext) toolContext.current = undefined;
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
        label: "Start Task",
        description:
            "Delegate a state-changing task to a fresh Worker (replacing any active Worker) and run a Verifier pass.",
        promptSnippet: "Delegate a state-changing task to a fresh Worker",
        executionMode: "sequential",
        reachesTools: () => "all",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                task: Type.String({
                    description: "Task brief for the Worker.",
                }),
            },
            { additionalProperties: false },
        ),
        renderResult: renderCooToolResult,
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            if (!params.task.trim()) {
                throw new Error("Task brief must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            delegationInFlight = true;
            const toolContext: { current: ExtensionToolContext | undefined } = { current: ctx };
            try {
                clearActiveTask(ctx);
                const { onStatus, onActivity } = createDelegationCallbacks(ctx, "coo", onUpdate);
                const host = await createPiHost(ctx, {
                    getActiveTools: () => pi.getActiveTools(),
                    getAllTools: () => pi.getAllTools(),
                    getActiveToolContext: () => toolContext.current,
                });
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
                activeToolContext = toolContext;
                reportDelegationFailure(ctx, outcome);
                setOutcomeStatus(ctx, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTask(ctx);
                throw new Error(`coo_start_task failed: ${errorText(error)}`, { cause: error });
            } finally {
                toolContext.current = undefined;
                delegationInFlight = false;
            }
        },
    });

    pi.registerTool({
        name: "coo_followup_task",
        label: "Follow Up Task",
        description:
            "Send follow-up instructions to the current turn's active Worker and run a fresh Verifier pass (which sees only this brief, not earlier briefs).",
        promptSnippet: "Send follow-up instructions to the active Worker",
        executionMode: "sequential",
        reachesTools: () => "all",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                followupInstructions: Type.String({
                    description: "Follow-up brief for the active Worker.",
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
            const toolContext = activeToolContext;
            if (!task || !toolContext) {
                throw new Error("No active Worker session. Call coo_start_task first.");
            }
            delegationInFlight = true;
            toolContext.current = ctx;
            try {
                const { onStatus, onActivity } = createDelegationCallbacks(
                    ctx,
                    `coo (followup ${task.followupCount + 1})`,
                    onUpdate,
                );
                const outcome = await followupTaskSession(
                    task,
                    params.followupInstructions,
                    signal,
                    onStatus,
                    onActivity,
                );
                reportDelegationFailure(ctx, outcome);
                setOutcomeStatus(ctx, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTask(ctx);
                throw new Error(`coo_followup_task failed: ${errorText(error)}`, { cause: error });
            } finally {
                toolContext.current = undefined;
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
