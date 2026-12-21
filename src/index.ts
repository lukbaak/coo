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
import { createPiHost, type VerifierModelOverrides } from "./pi-host.ts";
import { LEAD_SYSTEM_SECTION } from "./prompts.ts";
import { formatOutcomeForLead, toToolDetails } from "./report.ts";

const LEAD_DENY_TOOLS = new Set(["powershell", "submit_verdict"]);
const RESULT_PREVIEW_LINES = 10;
const VERIFIER_MODEL_FLAG = "coo-verifier-model";
const VERIFIER_THINKING_FLAG = "coo-verifier-thinking";
const VERIFIER_MODEL_ENV = "COO_VERIFIER_MODEL";
const VERIFIER_THINKING_ENV = "COO_VERIFIER_THINKING";

export function resolveVerifierOverrides(
    getFlagValue: (name: string) => boolean | string | undefined,
    env: Readonly<Record<string, string | undefined>> = process.env,
): VerifierModelOverrides {
    const flagModel = getFlagValue(VERIFIER_MODEL_FLAG);
    const flagThinking = getFlagValue(VERIFIER_THINKING_FLAG);
    const modelPattern =
        (typeof flagModel === "string" ? flagModel.trim() : "") || env[VERIFIER_MODEL_ENV]?.trim() || undefined;
    const thinkingLevel =
        (typeof flagThinking === "string" ? flagThinking.trim() : "") || env[VERIFIER_THINKING_ENV]?.trim() || undefined;
    return {
        ...(modelPattern !== undefined ? { modelPattern } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    };
}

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

interface ToolContextHandle {
    current: ExtensionToolContext | undefined;
}

interface ActiveDelegation {
    taskSession: ActiveTaskSession;
    toolContextHandle: ToolContextHandle;
}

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
    let activeDelegation: ActiveDelegation | null = null;
    let delegationInFlight = false;

    function setStatus(extensionContext: ExtensionContext, text: string | undefined): void {
        if (extensionContext.hasUI) extensionContext.ui.setStatus("coo", text);
    }

    function setOutcomeStatus(extensionContext: ExtensionContext, outcome: DelegationOutcome): void {
        if (outcome.status === "worker_error") setStatus(extensionContext, "coo: worker failed — awaiting Lead");
        else if (outcome.status === "verification_error") setStatus(extensionContext, "coo: verifier failed — awaiting Lead");
        else setStatus(extensionContext, "coo: awaiting Lead sign-off");
    }

    function clearActiveDelegation(extensionContext?: ExtensionContext): void {
        const delegation = activeDelegation;
        activeDelegation = null;
        if (delegation) {
            delegation.toolContextHandle.current = undefined;
            try {
                delegation.taskSession.worker.dispose();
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

    extensionApi.registerFlag(VERIFIER_MODEL_FLAG, {
        type: "string",
        description: "Override the model used by the coo Verifier (for example provider/model or provider/model:thinking).",
    });
    extensionApi.registerFlag(VERIFIER_THINKING_FLAG, {
        type: "string",
        description: "Override the thinking level used by the coo Verifier (off, minimal, low, medium, high, xhigh, max).",
    });

    extensionApi.registerTool({
        name: "coo_delegate",
        label: "Delegate Task",
        description:
            "Delegate a state-changing task or follow-up and run a Verifier pass. The first call starts a Worker; later calls before you reply to the user reuse it. After you reply, the next call starts a fresh Worker. The Verifier sees only this brief, not earlier briefs.",
        promptSnippet: "Delegate a state-changing task or follow-up to the Worker",
        executionMode: "sequential",
        reachesTools: () => "all",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                task: Type.String({
                    description: "Task or follow-up brief for the Worker.",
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
            const existingDelegation = activeDelegation;
            let delegationToolContextHandle: ToolContextHandle | undefined;
            try {
                let outcome: DelegationOutcome;
                if (existingDelegation) {
                    delegationToolContextHandle = existingDelegation.toolContextHandle;
                    existingDelegation.toolContextHandle.current = extensionToolContext;
                    const { onStatus, onActivity } = createDelegationCallbacks(
                        extensionToolContext,
                        `coo (followup ${existingDelegation.taskSession.followupCount + 1})`,
                        onUpdate,
                    );
                    outcome = await followupTaskSession(
                        existingDelegation.taskSession,
                        parameters.task,
                        signal,
                        onStatus,
                        onActivity,
                    );
                } else {
                    clearActiveDelegation(extensionToolContext);
                    const toolContextHandle: ToolContextHandle = {
                        current: extensionToolContext,
                    };
                    delegationToolContextHandle = toolContextHandle;
                    const { onStatus, onActivity } = createDelegationCallbacks(extensionToolContext, "coo", onUpdate);
                    const agentHost = await createPiHost(
                        extensionToolContext,
                        {
                            getActiveTools: () => extensionApi.getActiveTools(),
                            getAllTools: () => extensionApi.getAllTools(),
                            getActiveToolContext: () => toolContextHandle.current,
                        },
                        resolveVerifierOverrides((name) => extensionApi.getFlag(name)),
                    );
                    const { taskSession, outcome: newOutcome } = await startNewTaskSession(
                        agentHost,
                        {
                            task: parameters.task,
                        },
                        signal,
                        onStatus,
                        onActivity,
                    );
                    activeDelegation = { taskSession, toolContextHandle };
                    outcome = newOutcome;
                }
                reportDelegationFailure(extensionToolContext, outcome);
                setOutcomeStatus(extensionToolContext, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveDelegation(extensionToolContext);
                throw new Error(`coo_delegate failed: ${errorText(error)}`, { cause: error });
            } finally {
                if (delegationToolContextHandle) delegationToolContextHandle.current = undefined;
                delegationInFlight = false;
            }
        },
    });

    extensionApi.on("session_start", async (_event, extensionContext) => {
        clearActiveDelegation();
        const activeTools = new Set(extensionApi.getActiveTools().filter((name) => !LEAD_DENY_TOOLS.has(name)));
        const availableTools = new Set(extensionApi.getAllTools().map((tool) => tool.name));
        if (availableTools.has("coo_delegate")) activeTools.add("coo_delegate");
        extensionApi.setActiveTools([...activeTools]);
        setStatus(extensionContext, "coo: lead");
    });

    extensionApi.on("before_agent_start", async (event) => {
        event.systemPromptOptions.sections.coo_lead = LEAD_SYSTEM_SECTION;
    });

    extensionApi.on("agent_settled", async (_event, extensionContext) => {
        clearActiveDelegation();
        setStatus(extensionContext, "coo: lead");
    });

    extensionApi.on("session_tree", async (_event, extensionContext) => {
        clearActiveDelegation();
        setStatus(extensionContext, "coo: lead");
    });

    extensionApi.on("session_shutdown", async () => {
        clearActiveDelegation();
    });
}
