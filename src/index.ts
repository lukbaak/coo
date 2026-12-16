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
    type DelegationOutcome,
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

export function reportDelegationFailure(
    extensionContext: ExtensionContext,
    outcome: DelegationOutcome,
): void {
    if (outcome.status !== "worker_error" && outcome.status !== "verification_error") return;
    const label = outcome.status === "worker_error" ? "Worker failed" : "Verifier failed";
    const detail = outcome.error?.trim() ? `: ${outcome.error.trim()}` : ".";
    if (extensionContext.hasUI) extensionContext.ui.notify(`coo: ${label}${detail}`, "error");
    else console.error(`[coo] ${label}${detail}`);
}

type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

export function renderCooToolResult(
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    renderContext: ToolRenderContext,
) {
    const normalizedText = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "")
        .replace(/\t/g, "   ");
    const color = renderContext.isError ? "error" : "toolOutput";
    const styledText = normalizedText
        ? normalizedText
              .split("\n")
              .map((line) => theme.fg(color, line))
              .join("\n")
        : "";
    const previewAnchor = options.isPartial ? "end" : "start";
    let cachedRenderWidth: number | undefined;
    let cachedRenderedLines: string[] | undefined;

    return {
        render(width: number): string[] {
            if (!styledText || width <= 0) return [];
            if (cachedRenderedLines !== undefined && cachedRenderWidth === width) return cachedRenderedLines;
            if (options.expanded) {
                cachedRenderedLines = [
                    ...truncateToVisualLines(styledText, Number.POSITIVE_INFINITY, width, 0, "start").visualLines,
                ];
            } else {
                const preview = truncateToVisualLines(styledText, RESULT_PREVIEW_LINES, width, 0, previewAnchor);
                const previewLines = [...preview.visualLines];
                if (preview.skippedCount > 0) {
                    const truncationLabel =
                        previewAnchor === "end"
                            ? `... (${preview.skippedCount} earlier lines,`
                            : `... (${preview.skippedCount} more lines,`;
                    const hintText = `${theme.fg("muted", truncationLabel)} ${renderContext.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
                    const hintLine = truncateToVisualLines(hintText, 1, width, 0, "start").visualLines[0] ?? "";
                    if (hintLine) {
                        if (previewAnchor === "end") previewLines.unshift(hintLine);
                        else previewLines.push(hintLine);
                    }
                }
                cachedRenderedLines = previewLines;
            }
            cachedRenderWidth = width;
            return cachedRenderedLines;
        },
        invalidate(): void {
            cachedRenderWidth = undefined;
            cachedRenderedLines = undefined;
        },
    };
}

export default function cooExtension(extensionApi: ExtensionAPI): void {
    let activeTaskSession: ActiveTaskSession | null = null;
    let activeToolContextHandle: { current: ExtensionToolContext | undefined } | null = null;
    let delegationInFlight = false;

    function setStatus(extensionContext: ExtensionContext, text: string | undefined): void {
        if (extensionContext.hasUI) extensionContext.ui.setStatus("coo", text);
    }

    function setOutcomeStatus(extensionContext: ExtensionContext, outcome: DelegationOutcome): void {
        if (outcome.status === "worker_error") setStatus(extensionContext, "coo: worker failed — awaiting Lead");
        else if (outcome.status === "verification_error") setStatus(extensionContext, "coo: verifier failed — awaiting Lead");
        else setStatus(extensionContext, "coo: awaiting Lead sign-off");
    }

    function clearActiveTaskSession(extensionContext?: ExtensionContext): void {
        const taskSession = activeTaskSession;
        const toolContextHandle = activeToolContextHandle;
        activeTaskSession = null;
        activeToolContextHandle = null;
        if (toolContextHandle) toolContextHandle.current = undefined;
        if (taskSession) {
            try {
                taskSession.worker.dispose();
            } catch {
            }
        }
        if (extensionContext) setStatus(extensionContext, undefined);
    }

    function createDelegationCallbacks(
        extensionContext: ExtensionContext,
        statusPrefix: string,
        onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ) {
        const activityLines: string[] = [];
        const onStatus = (message: string) => {
            setStatus(extensionContext, `${statusPrefix}: ${message}`);
        };
        const onActivity = (message: string) => {
            const trimmedMessage = message.trim();
            if (!trimmedMessage) return;
            if (extensionContext.mode === "print") writeHeadlessActivity(trimmedMessage);
            if (!onUpdate) return;
            activityLines.push(trimmedMessage);
            onUpdate({
                content: [{ type: "text", text: activityLines.join("\n") }],
                details: undefined,
            });
        };
        return { onStatus, onActivity };
    }

    extensionApi.registerTool({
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
        async execute(_toolCallId, parameters, signal, onUpdate, extensionToolContext) {
            if (!parameters.task.trim()) {
                throw new Error("Task brief must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            delegationInFlight = true;
            const toolContextHandle: { current: ExtensionToolContext | undefined } = { current: extensionToolContext };
            try {
                clearActiveTaskSession(extensionToolContext);
                const { onStatus, onActivity } = createDelegationCallbacks(extensionToolContext, "coo", onUpdate);
                const agentHost = await createPiHost(extensionToolContext, {
                    getActiveTools: () => extensionApi.getActiveTools(),
                    getAllTools: () => extensionApi.getAllTools(),
                    getActiveToolContext: () => toolContextHandle.current,
                });
                const { taskSession, outcome } = await startNewTaskSession(
                    agentHost,
                    {
                        task: parameters.task,
                    },
                    signal,
                    onStatus,
                    onActivity,
                );
                activeTaskSession = taskSession;
                activeToolContextHandle = toolContextHandle;
                reportDelegationFailure(extensionToolContext, outcome);
                setOutcomeStatus(extensionToolContext, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTaskSession(extensionToolContext);
                throw new Error(`coo_start_task failed: ${errorText(error)}`, { cause: error });
            } finally {
                toolContextHandle.current = undefined;
                delegationInFlight = false;
            }
        },
    });

    extensionApi.registerTool({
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
        async execute(_toolCallId, parameters, signal, onUpdate, extensionToolContext) {
            if (!parameters.followupInstructions.trim()) {
                throw new Error("Follow-up instructions must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            const taskSession = activeTaskSession;
            const toolContextHandle = activeToolContextHandle;
            if (!taskSession || !toolContextHandle) {
                throw new Error("No active Worker session. Call coo_start_task first.");
            }
            delegationInFlight = true;
            toolContextHandle.current = extensionToolContext;
            try {
                const { onStatus, onActivity } = createDelegationCallbacks(
                    extensionToolContext,
                    `coo (followup ${taskSession.followupCount + 1})`,
                    onUpdate,
                );
                const outcome = await followupTaskSession(
                    taskSession,
                    parameters.followupInstructions,
                    signal,
                    onStatus,
                    onActivity,
                );
                reportDelegationFailure(extensionToolContext, outcome);
                setOutcomeStatus(extensionToolContext, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTaskSession(extensionToolContext);
                throw new Error(`coo_followup_task failed: ${errorText(error)}`, { cause: error });
            } finally {
                toolContextHandle.current = undefined;
                delegationInFlight = false;
            }
        },
    });

    extensionApi.on("session_start", async (_event, extensionContext) => {
        clearActiveTaskSession();
        const activeTools = new Set(extensionApi.getActiveTools().filter((name) => !LEAD_DENY_TOOLS.has(name)));
        const availableTools = new Set(extensionApi.getAllTools().map((tool) => tool.name));
        for (const name of ["coo_start_task", "coo_followup_task"]) {
            if (availableTools.has(name)) activeTools.add(name);
        }
        extensionApi.setActiveTools([...activeTools]);
        setStatus(extensionContext, "coo: lead");
    });

    extensionApi.on("before_agent_start", async (event) => {
        event.systemPromptOptions.sections.coo_lead = LEAD_SYSTEM_SECTION;
    });

    extensionApi.on("agent_settled", async (_event, extensionContext) => {
        clearActiveTaskSession();
        setStatus(extensionContext, "coo: lead");
    });

    extensionApi.on("session_tree", async (_event, extensionContext) => {
        clearActiveTaskSession();
        setStatus(extensionContext, "coo: lead");
    });

    extensionApi.on("session_shutdown", async () => {
        clearActiveTaskSession();
    });
}
