import { createHash } from "node:crypto";
import {
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    ModelRuntime,
    resolveCliModel,
    SessionManager,
    SettingsManager,
    type AgentSession,
    type AgentSessionEvent,
    type AgentToolResult,
    type ContextUsage,
    type ExtensionContext,
    type ExtensionToolContext,
    type ToolDefinition,
    type ToolInfo,
    type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import type { WorkerAction } from "./action-journal.ts";
import { RESPONSE_REVIEWER_SYSTEM_PROMPT, REVIEWER_SYSTEM_PROMPT, WORKER_SYSTEM_PROMPT } from "./prompts.ts";
import type {
    AgentHost,
    ResponseReviewerAgent,
    ResponseReviewerModelSelection,
    SubagentCallbacks,
    ReviewerAgent,
    ReviewerReport,
    WorkerAgent,
} from "./agent-host.ts";
import {
    parseThinkingLevel,
    VALID_THINKING_LEVELS,
    type ThinkingLevel,
    type ReviewerModelOverrides,
} from "./reviewer-overrides.ts";

export { parseThinkingLevel, type ThinkingLevel, type ReviewerModelOverrides };

export type CallableTool = ExtensionToolContext["tools"][number];
export type ToolCallOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

export interface ResolvedReviewerModelSelection {
    model: ExtensionContext["model"];
    thinkingLevel: ExtensionContext["thinkingLevel"];
    parsedThinkingLevel?: ThinkingLevel;
    warnings: string[];
    overridden: boolean;
}

export interface LeadToolsSource {
    getActiveTools: () => string[];
    getAllTools: () => ToolInfo[];
    getActiveToolContext: () => ExtensionToolContext | undefined;
}

export interface ForwardedToolFilterOptions {
    excludeTools?: readonly string[];
    existingToolNames?: Iterable<string>;
}

export interface PiHostConfig {
    cwd: string;
    model: ExtensionContext["model"];
    thinkingLevel: ExtensionContext["thinkingLevel"];
    reviewerModel?: ExtensionContext["model"];
    reviewerThinkingLevel?: ExtensionContext["thinkingLevel"];
    modelRuntime: ModelRuntime;
    projectTrusted: boolean;
    onWarning: (message: string) => void;
    leadTools?: LeadToolsSource;
}

export interface SubagentDefinition {
    label: "Worker" | "Reviewer";
    systemPrompt: string;
    model?: ExtensionContext["model"];
    thinkingLevel?: ExtensionContext["thinkingLevel"];
    excludeTools?: string[];
    extraTools?: Array<ToolDefinition<any, any, any>>;
    onToolResult?: (event: ToolResultEvent) => void;
    onToolStart?: (toolName: string) => void;
    onActivity?: (message: string) => void;
    onWarning?: (message: string) => void;
}

const BASE_REQUIRED_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];
const SUBAGENT_DENY_TOOLS = ["coo_delegate", "powershell"];
const WORKER_DENY_TOOLS = [...SUBAGENT_DENY_TOOLS, "submit_verdict"];
const REVIEWER_DENY_TOOLS = SUBAGENT_DENY_TOOLS;
const REVIEWER_REQUIRED_TOOLS = [...BASE_REQUIRED_TOOLS, "submit_verdict"];
const RESPONSE_REVIEWER_DENY_TOOLS = [...SUBAGENT_DENY_TOOLS, "submit_verdict"];
const RESPONSE_REVIEWER_REQUIRED_TOOLS = BASE_REQUIRED_TOOLS;
const FORWARD_EXCLUDED_TOOLS = new Set([
    ...BASE_REQUIRED_TOOLS,
    ...SUBAGENT_DENY_TOOLS,
    "submit_verdict",
]);

function matchesToolEntry(toolPattern: string, toolName: string): boolean {
    if (!toolPattern.includes("*")) return toolPattern === toolName;
    const pattern = toolPattern
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
    return new RegExp(`^${pattern}$`).test(toolName);
}

function isObjectSchema(value: unknown): value is TSchema {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toForwardedToolResult(
    toolName: string,
    outcome: ToolCallOutcome,
): AgentToolResult<unknown> {
    const nestedResult = outcome.result;
    const content = Array.isArray(nestedResult?.content) ? nestedResult.content : [];
    const isError = outcome.isError === true;
    return {
        content:
            isError && content.length === 0
                ? [{ type: "text", text: `Tool "${toolName}" failed.` }]
                : content,
        details: nestedResult?.details,
        ...(nestedResult?.structuredContent !== undefined
            ? { structuredContent: nestedResult.structuredContent }
            : {}),
        ...(isError ? { isError: true } : {}),
    };
}

type ToolInfoWithOutputSchema = ToolInfo & { outputSchema?: TSchema };

export function createForwardedToolDefinition(
    tool: CallableTool,
    toolInfo: ToolInfo | undefined,
    getActiveToolContext: () => ExtensionToolContext | undefined,
): ToolDefinition<TSchema, unknown> {
    const candidateOutputSchema =
        tool.outputSchema ?? (toolInfo as ToolInfoWithOutputSchema | undefined)?.outputSchema;
    const outputSchema = isObjectSchema(candidateOutputSchema) ? candidateOutputSchema : undefined;

    return {
        name: tool.name,
        label: tool.label || tool.name,
        description: tool.description,
        parameters: tool.parameters as TSchema,
        ...(outputSchema !== undefined ? { outputSchema } : {}),
        ...(tool.constrainedSampling !== undefined
            ? { constrainedSampling: tool.constrainedSampling }
            : {}),
        ...(tool.prepareArguments ? { prepareArguments: tool.prepareArguments } : {}),
        ...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
        ...(toolInfo?.promptGuidelines?.length ? { promptGuidelines: [...toolInfo.promptGuidelines] } : {}),
        ...(toolInfo?.namespace ? { namespace: toolInfo.namespace } : {}),
        ...(toolInfo?.annotations ? { annotations: { ...toolInfo.annotations } } : {}),
        async execute(_toolCallId, parameters, signal, onUpdate) {
            if (signal?.aborted) {
                return {
                    content: [{ type: "text", text: "Operation aborted" }],
                    details: {},
                    isError: true,
                };
            }
            const activeToolContext = getActiveToolContext();
            if (!activeToolContext) {
                throw new Error(
                    `Forwarded tool "${tool.name}" cannot run without an active coo delegation context.`,
                );
            }
            const outcome = await activeToolContext.executeTool(tool.name, parameters, {
                signal,
                onUpdate,
            });
            return toForwardedToolResult(tool.name, outcome);
        },
    };
}

export function createForwardedTools(
    leadToolsSource: LeadToolsSource | undefined,
    options: ForwardedToolFilterOptions = {},
): Array<ToolDefinition<TSchema, unknown>> {
    if (!leadToolsSource) return [];
    const activeToolContext = leadToolsSource.getActiveToolContext();
    if (!activeToolContext) return [];

    const activeToolNames = new Set(leadToolsSource.getActiveTools());
    const toolInfoByName = new Map(leadToolsSource.getAllTools().map((toolInfo) => [toolInfo.name, toolInfo]));
    const excludedToolPatterns = options.excludeTools ?? [];
    const seenToolNames = new Set<string>(options.existingToolNames ?? []);
    const forwardedTools: Array<ToolDefinition<TSchema, unknown>> = [];

    for (const tool of activeToolContext.tools ?? []) {
        if (!tool.name || !isObjectSchema(tool.parameters)) continue;
        if (!activeToolNames.has(tool.name)) continue;
        if (FORWARD_EXCLUDED_TOOLS.has(tool.name)) continue;
        if (seenToolNames.has(tool.name)) continue;
        if (excludedToolPatterns.some((toolPattern) => matchesToolEntry(toolPattern, tool.name))) continue;

        seenToolNames.add(tool.name);
        forwardedTools.push(
            createForwardedToolDefinition(
                tool,
                toolInfoByName.get(tool.name),
                leadToolsSource.getActiveToolContext,
            ),
        );
    }
    return forwardedTools;
}

export function reviewerToolSetErrorMessage(activeTools: string[]): string | undefined {
    if (
        REVIEWER_REQUIRED_TOOLS.some((name) => !activeTools.includes(name)) ||
        REVIEWER_DENY_TOOLS.some((name) => activeTools.includes(name))
    ) {
        return "Reviewer session did not activate the expected review tool set.";
    }
    return undefined;
}

export function responseReviewerToolSetErrorMessage(activeTools: string[]): string | undefined {
    if (
        RESPONSE_REVIEWER_REQUIRED_TOOLS.some((name) => !activeTools.includes(name)) ||
        RESPONSE_REVIEWER_DENY_TOOLS.some((name) => activeTools.includes(name))
    ) {
        return "Response Reviewer session did not activate the expected review tool set.";
    }
    return undefined;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function promptWithAbort(session: AgentSession, promptText: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Task aborted.");
    const onAbort = () => {
        void session.abort().catch(() => {});
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        await session.prompt(promptText);
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

interface SessionTurnState {
    clear(): void;
    getError(): string | undefined;
    lastAssistantText(): string;
    sawAssistantTurn(): boolean;
}

function trackSessionTurnState(session: AgentSession): SessionTurnState {
    let lastTurnError: string | undefined;
    let latestAssistantText = "";
    let assistantTurnRecorded = false;
    session.subscribe((event) => {
        if (event.type !== "turn_end" || event.message.role !== "assistant") return;
        assistantTurnRecorded = true;
        const text = event.message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n")
            .trim();
        if (text) latestAssistantText = text;
        if (event.message.stopReason === "error") {
            lastTurnError = event.message.errorMessage ?? "The model provider returned an error.";
        } else if (event.message.stopReason === "aborted") {
            lastTurnError = "The model provider aborted the turn.";
        } else {
            lastTurnError = undefined;
        }
    });
    return {
        clear() {
            lastTurnError = undefined;
            latestAssistantText = "";
            assistantTurnRecorded = false;
        },
        getError() {
            return lastTurnError;
        },
        lastAssistantText() {
            return latestAssistantText;
        },
        sawAssistantTurn() {
            return assistantTurnRecorded;
        },
    };
}

export async function createSubagentSession(
    config: PiHostConfig,
    definition: SubagentDefinition,
): Promise<AgentSession> {
    const baseExtraTools = definition.extraTools ?? [];
    const forwardedTools = createForwardedTools(config.leadTools, {
        excludeTools: definition.excludeTools,
        existingToolNames: baseExtraTools.map((tool) => tool.name),
    });
    const extraTools = [...baseExtraTools, ...forwardedTools];

    const settingsManager = SettingsManager.create(config.cwd, getAgentDir(), {
        projectTrusted: config.projectTrusted,
    });
    settingsManager.applyOverrides({ compaction: { enabled: true } });

    const resourceLoader = new DefaultResourceLoader({
        cwd: config.cwd,
        agentDir: getAgentDir(),
        settingsManager,
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
        systemPromptOverride: () => definition.systemPrompt,
        appendSystemPromptOverride: () => [],
        extensionFactories: [
            (extensionApi) => {
                for (const tool of extraTools) extensionApi.registerTool(tool);
                extensionApi.on("tool_result", async (event) => definition.onToolResult?.(event));
            },
        ],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
        cwd: config.cwd,
        model: definition.model ?? config.model,
        thinkingLevel: definition.thinkingLevel ?? config.thinkingLevel,
        modelRuntime: config.modelRuntime,
        tools: ["*"],
        excludeTools: definition.excludeTools,
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.inMemory(config.cwd),
    });

    if (definition.onToolStart) {
        const onToolStart = definition.onToolStart;
        session.subscribe((event) => {
            if (event.type === "tool_execution_start") onToolStart(event.toolName);
        });
    }
    if (definition.onActivity) {
        const onActivity = definition.onActivity;
        let lastContextUsageSnapshot: string | undefined;
        session.subscribe((event) => {
            const message = activityFromSessionEvent(definition.label, event);
            if (message) onActivity(message);
            if (event.type !== "turn_end" && event.type !== "compaction_end" && event.type !== "agent_end") {
                return;
            }
            const contextUsage = session.getContextUsage();
            if (!contextUsage) return;
            const contextUsageSnapshot = contextUsageSnapshotIfChanged(lastContextUsageSnapshot, contextUsage);
            if (contextUsageSnapshot === undefined) return;
            lastContextUsageSnapshot = contextUsageSnapshot;
            onActivity(formatContextUsageActivityLine(definition.label, contextUsage));
        });
    }
    session.subscribe((event) => {
        let warning: string | undefined;
        if (event.type === "compaction_start" && event.reason === "overflow") {
            warning = `${definition.label} hit context overflow and compacted its history; earlier details may be summarized.`;
        } else if (event.type === "compaction_end" && event.errorMessage) {
            warning = `${definition.label} context compaction failed: ${event.errorMessage}`;
        }
        if (warning) {
            config.onWarning(warning);
            definition.onWarning?.(warning);
        }
    });

    try {
        await session.bindExtensions({});
    } catch (error) {
        session.dispose();
        throw error;
    }

    return session;
}

function formatActivityDuration(durationMs: number): string {
    const roundedDurationMs = Math.round(durationMs);
    if (roundedDurationMs < 1000) return `${roundedDurationMs}ms`;
    const tenthsOfSecond = Math.round(roundedDurationMs / 100);
    if (tenthsOfSecond < 600) return `${(tenthsOfSecond / 10).toFixed(1)}s`;
    const totalSeconds = Math.round(roundedDurationMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m${seconds}s`;
}

function bashCommandFromToolArguments(toolName: string, args: unknown): string | undefined {
    if (toolName !== "bash") return undefined;
    if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
    const command = (args as Record<string, unknown>).command;
    return typeof command === "string" ? command : undefined;
}

function formatActivityTimestamp(now: Date): string {
    const hours = String(now.getHours()).padStart(2, "0");
    const minutes = String(now.getMinutes()).padStart(2, "0");
    const seconds = String(now.getSeconds()).padStart(2, "0");
    return `${hours}:${minutes}:${seconds}`;
}

export function formatCompactTokenCount(count: number): string {
    if (count < 1000) return count.toString();
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

export function formatContextUsage(contextUsage: ContextUsage): string {
    const formattedContextWindow = formatCompactTokenCount(contextUsage.contextWindow);
    return contextUsage.percent === null
        ? `?/${formattedContextWindow}`
        : `${contextUsage.percent.toFixed(1)}%/${formattedContextWindow}`;
}

export function formatContextUsageActivityLine(
    label: "Worker" | "Reviewer",
    contextUsage: ContextUsage,
    now: Date = new Date(),
): string {
    return `${formatActivityTimestamp(now)} ${label}: context ${formatContextUsage(contextUsage)}`;
}

export function contextUsageSnapshotIfChanged(
    previousSnapshot: string | undefined,
    contextUsage: ContextUsage,
): string | undefined {
    const snapshot = formatContextUsage(contextUsage);
    return snapshot === previousSnapshot ? undefined : snapshot;
}

function operationKeyFromToolCallId(toolCallId: string): string {
    const digest = createHash("sha256").update(toolCallId).digest("hex");
    return digest.slice(0, 8);
}

export function activityFromSessionEvent(
    label: "Worker" | "Reviewer",
    event: AgentSessionEvent,
    now: Date = new Date(),
): string | undefined {
    if (event.type === "tool_execution_start") {
        const operationKey = operationKeyFromToolCallId(event.toolCallId);
        const bashCommand = bashCommandFromToolArguments(event.toolName, event.args);
        const suffix = bashCommand === undefined ? "" : ` — ${bashCommand}`;
        return `${formatActivityTimestamp(now)} ${operationKey} ${label}: ${event.toolName}${suffix}`;
    }
    if (event.type === "tool_execution_end") {
        const operationKey = operationKeyFromToolCallId(event.toolCallId);
        const duration = event.durationMs === undefined ? "" : ` in ${formatActivityDuration(event.durationMs)}`;
        const error = event.isError ? " (error)" : "";
        return `${formatActivityTimestamp(now)} ${operationKey} ${label}: ${event.toolName} finished${duration}${error}`;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
        const text = event.message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n")
            .trim();
        if (!text) return undefined;
        return text.includes("\n") ? `${label}:\n${text}` : `${label}: ${text}`;
    }
    return undefined;
}

export function actionFromToolResult(event: ToolResultEvent): WorkerAction | undefined {
    if (event.toolName === "write" || event.toolName === "edit") {
        if (event.isError) return undefined;
        const path = event.input.path;
        return typeof path === "string" && path.trim() ? { kind: event.toolName, path } : undefined;
    }
    if (event.toolName === "bash") {
        const command = event.input.command;
        if (typeof command !== "string") return undefined;
        return { kind: "bash", command };
    }
    return undefined;
}

async function createPiWorker(
    config: PiHostConfig,
    callbacks: SubagentCallbacks = {},
): Promise<WorkerAgent> {
    let disposed = false;
    let recordedRoundActions: WorkerAction[] = [];

    const session = await createSubagentSession(config, {
        label: "Worker",
        systemPrompt: WORKER_SYSTEM_PROMPT,
        excludeTools: WORKER_DENY_TOOLS,
        onToolResult: (event) => {
            const workerAction = actionFromToolResult(event);
            if (workerAction) recordedRoundActions.push(workerAction);
        },
        onToolStart: callbacks.onToolStart,
        onActivity: callbacks.onActivity,
        onWarning: callbacks.onWarning,
    });
    const activeTools = session.getActiveToolNames();
    if (
        WORKER_DENY_TOOLS.some((name) => activeTools.includes(name)) ||
        BASE_REQUIRED_TOOLS.some((name) => !activeTools.includes(name))
    ) {
        session.dispose();
        throw new Error("Worker session did not activate the expected implementation tool set.");
    }
    const sessionTurnState = trackSessionTurnState(session);

    return {
        async prompt(promptText, signal) {
            recordedRoundActions = [];
            sessionTurnState.clear();
            try {
                await promptWithAbort(session, promptText, signal);
                if (signal?.aborted) throw new Error("Task aborted.");
                const failure = sessionTurnState.getError();
                if (failure) {
                    return {
                        text: "",
                        actions: [...recordedRoundActions],
                        error: failure,
                    };
                }
                if (!sessionTurnState.sawAssistantTurn()) {
                    return {
                        text: "",
                        actions: [...recordedRoundActions],
                        error: "Worker run completed without an assistant turn.",
                    };
                }
                return {
                    text: sessionTurnState.lastAssistantText(),
                    actions: [...recordedRoundActions],
                };
            } catch (error) {
                if (signal?.aborted) throw error;
                return {
                    text: "",
                    actions: [...recordedRoundActions],
                    error: errorText(error),
                };
            }
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            session.dispose();
        },
    };
}

const verdictValueSchema = Type.Unsafe<"clean" | "changes_requested">({
    type: "string",
    enum: ["clean", "changes_requested"],
    description: "Review verdict.",
});

export const verdictSchema = Type.Object(
    {
        verdict: verdictValueSchema,
        report: Type.String({
            description: "Non-empty review report.",
        }),
    },
    { additionalProperties: false },
);

export type VerdictParameters = Static<typeof verdictSchema>;

export function toReviewerReport(parameters: VerdictParameters): ReviewerReport {
    const report = parameters.report.trim();
    if (!report) {
        throw new Error("submit_verdict requires a non-empty review report.");
    }
    return parameters.verdict === "clean" ? { summary: report } : { changeRequest: report };
}

function fallbackReviewerReport(): ReviewerReport {
    return {
        summary: "The Reviewer finished without calling submit_verdict.",
        protocolError: "The Reviewer did not submit a structured verdict after one recovery prompt.",
    };
}

const VERDICT_RECOVERY_PROMPT =
    "You ended the review without a verdict. Call submit_verdict now with your verdict and report.";

interface ReviewerSessionSetup {
    systemPrompt: string;
    excludeTools: string[];
    extraTools?: Array<ToolDefinition<any, any, any>>;
    validateToolSet: (activeTools: string[]) => string | undefined;
    callbacks: SubagentCallbacks;
}

async function createReviewerSubagentSession(
    config: PiHostConfig,
    setup: ReviewerSessionSetup,
): Promise<AgentSession> {
    const activeModel = config.reviewerModel ?? config.model;
    const activeThinkingLevel = config.reviewerThinkingLevel ?? config.thinkingLevel;
    const session = await createSubagentSession(config, {
        label: "Reviewer",
        systemPrompt: setup.systemPrompt,
        model: activeModel,
        thinkingLevel: activeThinkingLevel,
        excludeTools: setup.excludeTools,
        extraTools: setup.extraTools,
        onToolStart: setup.callbacks.onToolStart,
        onActivity: setup.callbacks.onActivity,
        onWarning: setup.callbacks.onWarning,
    });
    const activeTools = session.getActiveToolNames();
    const toolSetErrorMessage = setup.validateToolSet(activeTools);
    if (toolSetErrorMessage) {
        session.dispose();
        throw new Error(toolSetErrorMessage);
    }
    if ((modelsDiffer(activeModel, config.model) || activeThinkingLevel !== config.thinkingLevel) && activeModel) {
        const thinkingSuffix = activeThinkingLevel ? `:${activeThinkingLevel}` : "";
        setup.callbacks.onActivity?.(
            `Reviewer model: ${activeModel.provider}/${activeModel.id}${thinkingSuffix}`,
        );
    }
    return session;
}

async function createPiVerdictReviewer(
    config: PiHostConfig,
    systemPrompt: string,
    callbacks: SubagentCallbacks = {},
): Promise<ReviewerAgent> {
    let capturedVerdict: ReviewerReport | undefined;
    let disposed = false;

    const submitVerdictTool: ToolDefinition<typeof verdictSchema, ReviewerReport> = {
        name: "submit_verdict",
        label: "Submit Reviewer Report",
        description:
            "Submit the final review verdict and end this review pass. Call alone after all other tool results have returned.",
        executionMode: "sequential",
        parameters: verdictSchema,
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        async execute(_toolCallId, parameters: VerdictParameters) {
            capturedVerdict = toReviewerReport(parameters);
            return {
                content: [{ type: "text", text: "Reviewer report recorded." }],
                details: capturedVerdict,
                terminate: true,
            };
        },
    };

    const session = await createReviewerSubagentSession(config, {
        systemPrompt,
        excludeTools: REVIEWER_DENY_TOOLS,
        extraTools: [submitVerdictTool],
        validateToolSet: reviewerToolSetErrorMessage,
        callbacks,
    });
    const sessionTurnState = trackSessionTurnState(session);
    session.subscribe((event) => {
        if (event.type === "turn_start") capturedVerdict = undefined;
    });

    return {
        async review(promptText, signal) {
            capturedVerdict = undefined;
            sessionTurnState.clear();
            await promptWithAbort(session, promptText, signal);
            if (signal?.aborted) throw new Error("Task aborted.");
            const firstFailure = sessionTurnState.getError();
            if (firstFailure) throw new Error(`Reviewer run failed: ${firstFailure}`);
            if (!sessionTurnState.sawAssistantTurn()) {
                throw new Error("Reviewer run completed without an assistant turn.");
            }
            if (!capturedVerdict) {
                sessionTurnState.clear();
                await promptWithAbort(session, VERDICT_RECOVERY_PROMPT, signal);
                if (signal?.aborted) throw new Error("Task aborted.");
                const recoveryFailure = sessionTurnState.getError();
                if (recoveryFailure) throw new Error(`Reviewer run failed: ${recoveryFailure}`);
                if (!sessionTurnState.sawAssistantTurn()) {
                    throw new Error("Reviewer recovery completed without an assistant turn.");
                }
            }
            return capturedVerdict ?? fallbackReviewerReport();
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            session.dispose();
        },
    };
}

async function createPiReviewer(
    config: PiHostConfig,
    callbacks: SubagentCallbacks = {},
): Promise<ReviewerAgent> {
    return createPiVerdictReviewer(config, REVIEWER_SYSTEM_PROMPT, callbacks);
}

function resolveResponseReviewerModelSelection(
    config: PiHostConfig,
    selection: ResponseReviewerModelSelection,
): { model: ExtensionContext["model"]; thinkingLevel: ExtensionContext["thinkingLevel"] } {
    const modelReference = selection.model;
    let inheritedModel: ExtensionContext["model"] = undefined;
    if (modelReference) {
        if (
            config.model &&
            config.model.provider === modelReference.provider &&
            config.model.id === modelReference.id
        ) {
            inheritedModel = config.model;
        } else {
            inheritedModel = config.modelRuntime.getModel(modelReference.provider, modelReference.id);
        }
    }
    const inheritedThinkingLevel = selection.thinkingLevel
        ? parseThinkingLevel(selection.thinkingLevel)
        : undefined;
    const resolved = resolveReviewerModelSelection({
        defaultModel: inheritedModel,
        defaultThinkingLevel: inheritedThinkingLevel,
        modelRuntime: config.modelRuntime,
        overrides: selection.overrides,
    });
    if (!resolved.model && modelReference) {
        throw new Error(
            `Reviewer model "${modelReference.provider}/${modelReference.id}" could not be resolved.`,
        );
    }
    return { model: resolved.model, thinkingLevel: resolved.thinkingLevel };
}

async function createPiResponseReviewer(
    config: PiHostConfig,
    callbacks: SubagentCallbacks = {},
): Promise<ResponseReviewerAgent> {
    let disposed = false;
    const session = await createReviewerSubagentSession(config, {
        systemPrompt: RESPONSE_REVIEWER_SYSTEM_PROMPT,
        excludeTools: RESPONSE_REVIEWER_DENY_TOOLS,
        validateToolSet: responseReviewerToolSetErrorMessage,
        callbacks,
    });
    const sessionTurnState = trackSessionTurnState(session);

    return {
        async review(promptText, signal) {
            sessionTurnState.clear();
            await promptWithAbort(session, promptText, signal);
            if (signal?.aborted) throw new Error("Task aborted.");
            const failure = sessionTurnState.getError();
            if (failure) throw new Error(`Response Reviewer run failed: ${failure}`);
            if (!sessionTurnState.sawAssistantTurn()) {
                throw new Error("Response Reviewer run completed without an assistant turn.");
            }
            const reviewText = sessionTurnState.lastAssistantText().trim();
            if (!reviewText) {
                throw new Error("Response Reviewer run completed without a review.");
            }
            return reviewText;
        },
        async applyModelSelection(selection) {
            const resolved = resolveResponseReviewerModelSelection(config, selection);
            if (resolved.model && modelsDiffer(resolved.model, session.model)) {
                await session.setModel(resolved.model);
            }
            if (
                resolved.thinkingLevel !== undefined &&
                resolved.thinkingLevel !== session.thinkingLevel
            ) {
                session.setThinkingLevel(resolved.thinkingLevel);
            }
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            session.dispose();
        },
    };
}

function modelsDiffer(
    first: ExtensionContext["model"],
    second: ExtensionContext["model"],
): boolean {
    if (first === second) return false;
    if (!first || !second) return true;
    return first.provider !== second.provider || first.id !== second.id;
}

export function resolveReviewerModelSelection(options: {
    defaultModel: ExtensionContext["model"];
    defaultThinkingLevel: ExtensionContext["thinkingLevel"];
    modelRuntime: ModelRuntime;
    overrides?: ReviewerModelOverrides;
}): ResolvedReviewerModelSelection {
    const modelPattern = options.overrides?.modelPattern?.trim() || undefined;
    const thinkingLevelInput = options.overrides?.thinkingLevel?.trim() || undefined;

    let explicitThinkingLevel: ThinkingLevel | undefined;
    if (thinkingLevelInput !== undefined) {
        explicitThinkingLevel = parseThinkingLevel(thinkingLevelInput);
        if (!explicitThinkingLevel) {
            throw new Error(
                `Invalid Reviewer thinking level "${thinkingLevelInput}". Expected one of: ${VALID_THINKING_LEVELS.join(", ")}.`,
            );
        }
    }

    if (!modelPattern) {
        return {
            model: options.defaultModel,
            thinkingLevel: explicitThinkingLevel ?? options.defaultThinkingLevel,
            warnings: [],
            overridden: explicitThinkingLevel !== undefined,
        };
    }

    const resolved = resolveCliModel({
        cliModel: modelPattern,
        cliThinking: explicitThinkingLevel,
        modelRuntime: options.modelRuntime,
    });
    if (resolved.error || !resolved.model) {
        throw new Error(resolved.error ?? `Reviewer model "${modelPattern}" could not be resolved.`);
    }

    return {
        model: resolved.model,
        thinkingLevel: explicitThinkingLevel ?? resolved.thinkingLevel ?? options.defaultThinkingLevel,
        ...(resolved.thinkingLevel !== undefined ? { parsedThinkingLevel: resolved.thinkingLevel } : {}),
        warnings: resolved.warning ? [resolved.warning] : [],
        overridden: true,
    };
}

export async function createPiHost(
    extensionContext: ExtensionContext,
    leadTools?: LeadToolsSource,
    reviewerOverrides?: ReviewerModelOverrides,
): Promise<AgentHost> {
    const onWarning = (message: string) => {
        const activeToolContext = leadTools?.getActiveToolContext() ?? extensionContext;
        if (activeToolContext.hasUI) activeToolContext.ui.notify(message, "warning");
        else console.warn(`[coo] ${message}`);
    };
    const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
    const reviewerSelection = resolveReviewerModelSelection({
        defaultModel: extensionContext.model,
        defaultThinkingLevel: extensionContext.thinkingLevel,
        modelRuntime,
        overrides: reviewerOverrides,
    });
    for (const warning of reviewerSelection.warnings) {
        onWarning(`Reviewer model override: ${warning}`);
    }
    if (reviewerOverrides?.modelPattern?.trim() && reviewerSelection.model) {
        const auth = await modelRuntime.getAuth(reviewerSelection.model);
        if (!auth) {
            throw new Error(
                `Reviewer model "${reviewerSelection.model.provider}/${reviewerSelection.model.id}" cannot run because provider "${reviewerSelection.model.provider}" is not configured.`,
            );
        }
    }
    const config: PiHostConfig = {
        cwd: extensionContext.cwd,
        model: extensionContext.model,
        thinkingLevel: extensionContext.thinkingLevel,
        reviewerModel: reviewerSelection.model,
        reviewerThinkingLevel: reviewerSelection.thinkingLevel,
        modelRuntime,
        projectTrusted: extensionContext.isProjectTrusted(),
        onWarning,
        leadTools,
    };
    return {
        createWorker: (callbacks) => createPiWorker(config, callbacks),
        createReviewer: (callbacks) => createPiReviewer(config, callbacks),
        createResponseReviewer: (callbacks) => createPiResponseReviewer(config, callbacks),
    };
}
