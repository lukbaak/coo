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

export function renderCooToolResult(
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: ToolRenderContext,
) {
    const normalizedText = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "")
        .replace(/\t/g, "   ");
    const color = context.isError ? "error" : "toolOutput";
    const styledText = normalizedText
        ? normalizedText
              .split("\n")
              .map((line) => theme.fg(color, line))
              .join("\n")
        : "";
    const previewAnchor = options.isPartial ? "end" : "start";
    let cachedWidth: number | undefined;
    let cachedLines: string[] | undefined;

    return {
        render(width: number): string[] {
            if (!styledText || width <= 0) return [];
            if (cachedLines !== undefined && cachedWidth === width) return cachedLines;
            if (options.expanded) {
                cachedLines = [
                    ...truncateToVisualLines(styledText, Number.POSITIVE_INFINITY, width, 0, "start").visualLines,
                ];
            } else {
                const preview = truncateToVisualLines(styledText, RESULT_PREVIEW_LINES, width, 0, previewAnchor);
                const lines = [...preview.visualLines];
                if (preview.skippedCount > 0) {
                    const label =
                        previewAnchor === "end"
                            ? `... (${preview.skippedCount} earlier lines,`
                            : `... (${preview.skippedCount} more lines,`;
                    const hintText = `${theme.fg("muted", label)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
                    const hintLine = truncateToVisualLines(hintText, 1, width, 0, "start").visualLines[0] ?? "";
                    if (hintLine) {
                        if (previewAnchor === "end") lines.unshift(hintLine);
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
    let activeToolContextHandle: { current: ExtensionToolContext | undefined } | null = null;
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
        const toolContextHandle = activeToolContextHandle;
        activeTask = null;
        activeToolContextHandle = null;
        if (toolContextHandle) toolContextHandle.current = undefined;
        if (task) {
            try {
                task.worker.dispose();
            } catch {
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
            const toolContextHandle: { current: ExtensionToolContext | undefined } = { current: ctx };
            try {
                clearActiveTask(ctx);
                const { onStatus, onActivity } = createDelegationCallbacks(ctx, "coo", onUpdate);
                const host = await createPiHost(ctx, {
                    getActiveTools: () => pi.getActiveTools(),
                    getAllTools: () => pi.getAllTools(),
                    getActiveToolContext: () => toolContextHandle.current,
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
                activeToolContextHandle = toolContextHandle;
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
                toolContextHandle.current = undefined;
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
            const toolContextHandle = activeToolContextHandle;
            if (!task || !toolContextHandle) {
                throw new Error("No active Worker session. Call coo_start_task first.");
            }
            delegationInFlight = true;
            toolContextHandle.current = ctx;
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
                toolContextHandle.current = undefined;
                delegationInFlight = false;
            }
        },
    });

    pi.on("session_start", async (_event, ctx) => {
        clearActiveTask();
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

    pi.on("agent_settled", async (_event, ctx) => {
        clearActiveTask();
        setStatus(ctx, "coo: lead");
    });

    pi.on("session_tree", async (_event, ctx) => {
        clearActiveTask();
        setStatus(ctx, "coo: lead");
    });

    pi.on("session_shutdown", async () => {
        clearActiveTask();
    });
}
