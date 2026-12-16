/**
 * Pi host adapter for the Worker and Verifier sessions.
 *
 * Both are separate in-process Pi sessions with their own context, settings and
 * session manager. Both children disable extensions (`noExtensions: true`),
 * keeping them out of the shared cwd extension cache and avoiding duplicate
 * MCP/extension connections. Inline factories register the Verifier's
 * submit_verdict tool and proxy wrappers for active non-builtin Lead tools,
 * which execute through the active Lead call's ExtensionToolContext.executeTool().
 * Skills and AGENTS.md/CLAUDE.md stay enabled for both agents.
 */

import {
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    type AgentSession,
    type AgentSessionEvent,
    type AgentToolResult,
    type ExtensionContext,
    type ExtensionToolContext,
    type ToolDefinition,
    type ToolInfo,
    type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import type { WorkerAction } from "./action-journal.ts";
import { VERIFIER_SYSTEM_PROMPT, WORKER_SYSTEM_PROMPT } from "./prompts.ts";
import type {
    AgentHost,
    HostAgentOptions,
    VerifierAgent,
    VerifierReport,
    WorkerAgent,
} from "./agent-host.ts";

export type CallableTool = ExtensionToolContext["tools"][number];
export type ToolCallOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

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
    modelRuntime: ModelRuntime;
    /** Mirrors the Lead session's project trust so project settings and skills load. */
    projectTrusted: boolean;
    onWarning: (message: string) => void;
    /** Optional Lead tool bridge used to forward active non-builtin tools into subagents. */
    leadTools?: LeadToolsSource;
}

export interface SubagentDefinition {
    label: "Worker" | "Verifier";
    systemPrompt: string;
    excludeTools?: string[];
    extraTools?: Array<ToolDefinition<any, any, any>>;
    onToolResult?: (event: ToolResultEvent) => void;
    onToolStart?: (toolName: string) => void;
    onActivity?: (message: string) => void;
    onWarning?: (message: string) => void;
}

const BASE_REQUIRED_TOOLS = ["read", "write", "edit", "bash", "grep", "find", "ls"];
const SUBAGENT_DENY_TOOLS = ["coo_start_task", "coo_followup_task", "powershell"];
const WORKER_DENY_TOOLS = [...SUBAGENT_DENY_TOOLS, "submit_verdict"];
const VERIFIER_DENY_TOOLS = SUBAGENT_DENY_TOOLS;
const VERIFIER_REQUIRED_TOOLS = [...BASE_REQUIRED_TOOLS, "submit_verdict"];
const FORWARD_EXCLUDED_TOOLS = new Set([
    ...BASE_REQUIRED_TOOLS,
    ...SUBAGENT_DENY_TOOLS,
    "submit_verdict",
]);

function matchesToolEntry(entry: string, name: string): boolean {
    if (!entry.includes("*")) return entry === name;
    const pattern = entry
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
    return new RegExp(`^${pattern}$`).test(name);
}

function isObjectSchema(value: unknown): value is TSchema {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Convert a nested Lead tool outcome into a subagent AgentToolResult.
 *
 * Preserves error status (even when Pi's runToolCall sets outcome.isError
 * without setting outcome.result.isError), content, details, and
 * structuredContent. Deliberately omits usage (already accounted on the Lead's
 * parent coo tool result by NestedToolCallRunner) and terminate (so forwarded
 * tools cannot short-circuit Worker/Verifier turns).
 */
export function toForwardedToolResult(
    toolName: string,
    outcome: ToolCallOutcome,
): AgentToolResult<unknown> {
    const raw = outcome.result;
    const content = Array.isArray(raw?.content) ? raw.content : [];
    const isError = outcome.isError === true;
    return {
        content:
            isError && content.length === 0
                ? [{ type: "text", text: `Tool "${toolName}" failed.` }]
                : content,
        details: raw?.details,
        ...(raw?.structuredContent !== undefined
            ? { structuredContent: raw.structuredContent }
            : {}),
        ...(isError ? { isError: true } : {}),
    };
}

type ToolInfoWithOutputSchema = ToolInfo & { outputSchema?: TSchema };

/** Build a subagent ToolDefinition proxy that executes via the active Lead ExtensionToolContext. */
export function createForwardedToolDefinition(
    tool: CallableTool,
    info: ToolInfo | undefined,
    getActiveToolContext: () => ExtensionToolContext | undefined,
): ToolDefinition<TSchema, unknown> {
    const candidateOutputSchema =
        tool.outputSchema ?? (info as ToolInfoWithOutputSchema | undefined)?.outputSchema;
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
        ...(info?.promptGuidelines?.length ? { promptGuidelines: [...info.promptGuidelines] } : {}),
        ...(info?.namespace ? { namespace: info.namespace } : {}),
        ...(info?.annotations ? { annotations: { ...info.annotations } } : {}),
        async execute(_toolCallId, params, signal, onUpdate) {
            if (signal?.aborted) {
                return {
                    content: [{ type: "text", text: "Operation aborted" }],
                    details: {},
                    isError: true,
                };
            }
            const activeCtx = getActiveToolContext();
            if (!activeCtx) {
                throw new Error(
                    `Forwarded tool "${tool.name}" cannot run without an active coo delegation context.`,
                );
            }
            const outcome = await activeCtx.executeTool(tool.name, params, {
                signal,
                onUpdate,
            });
            return toForwardedToolResult(tool.name, outcome);
        },
    };
}

/**
 * Select active, callable non-builtin tools from the Lead session and wrap them
 * as subagent proxy ToolDefinitions.
 */
export function createForwardedTools(
    source: LeadToolsSource | undefined,
    options: ForwardedToolFilterOptions = {},
): Array<ToolDefinition<TSchema, unknown>> {
    if (!source) return [];
    const activeCtx = source.getActiveToolContext();
    if (!activeCtx) return [];

    const activeNames = new Set(source.getActiveTools());
    const toolInfoByName = new Map(source.getAllTools().map((info) => [info.name, info]));
    const excludeTools = options.excludeTools ?? [];
    const seen = new Set<string>(options.existingToolNames ?? []);
    const forwarded: Array<ToolDefinition<TSchema, unknown>> = [];

    for (const tool of activeCtx.tools ?? []) {
        if (!tool.name || !isObjectSchema(tool.parameters)) continue;
        if (!activeNames.has(tool.name)) continue;
        if (FORWARD_EXCLUDED_TOOLS.has(tool.name)) continue;
        if (seen.has(tool.name)) continue;
        if (excludeTools.some((entry) => matchesToolEntry(entry, tool.name))) continue;

        seen.add(tool.name);
        forwarded.push(
            createForwardedToolDefinition(
                tool,
                toolInfoByName.get(tool.name),
                source.getActiveToolContext,
            ),
        );
    }
    return forwarded;
}

export function verifierToolSetError(activeTools: string[]): string | undefined {
    if (
        VERIFIER_REQUIRED_TOOLS.some((name) => !activeTools.includes(name)) ||
        VERIFIER_DENY_TOOLS.some((name) => activeTools.includes(name))
    ) {
        return "Verifier session did not activate the expected verification tool set.";
    }
    return undefined;
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function promptWithAbort(session: AgentSession, text: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error("Task aborted.");
    const onAbort = () => {
        void session.abort().catch(() => {
            // The session may already have settled; the prompt call reports the outcome.
        });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        await session.prompt(text);
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

interface SessionErrorState {
    clear(): void;
    get(): string | undefined;
    lastAssistantText(): string;
    sawAssistantTurn(): boolean;
}

/**
 * Record the last assistant turn's outcome. Pi resolves prompt() after an
 * error, so callers check this state after each prompt.
 */
function trackSessionErrors(session: AgentSession): SessionErrorState {
    let lastError: string | undefined;
    let lastText = "";
    let sawTurn = false;
    session.subscribe((event) => {
        if (event.type !== "turn_end" || event.message.role !== "assistant") return;
        sawTurn = true;
        const text = event.message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n")
            .trim();
        if (text) lastText = text;
        if (event.message.stopReason === "error") {
            lastError = event.message.errorMessage ?? "The model provider returned an error.";
        } else if (event.message.stopReason === "aborted") {
            lastError = "The model provider aborted the turn.";
        } else {
            lastError = undefined;
        }
    });
    return {
        clear() {
            lastError = undefined;
            lastText = "";
            sawTurn = false;
        },
        get() {
            return lastError;
        },
        lastAssistantText() {
            return lastText;
        },
        sawAssistantTurn() {
            return sawTurn;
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

    // Load disk settings so custom skill paths and compaction settings apply.
    // Compaction is enabled; overflow compaction is surfaced as a warning.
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
            (pi) => {
                for (const tool of extraTools) pi.registerTool(tool);
                pi.on("tool_result", async (event) => definition.onToolResult?.(event));
            },
        ],
    });
    await resourceLoader.reload();

    const { session } = await createAgentSession({
        cwd: config.cwd,
        model: config.model,
        thinkingLevel: config.thinkingLevel,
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
        session.subscribe((event) => {
            const message = activityFromSessionEvent(definition.label, event);
            if (message) onActivity(message);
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
    const roundedMs = Math.round(durationMs);
    if (roundedMs < 1000) return `${roundedMs}ms`;
    const tenths = Math.round(roundedMs / 100);
    if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
    const totalSeconds = Math.round(roundedMs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m${seconds}s`;
}

function toolActivityDetail(toolName: string, args: unknown): string | undefined {
    if (toolName !== "bash") return undefined;
    if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
    const command = (args as Record<string, unknown>).command;
    return typeof command === "string" ? command : undefined;
}

function formatActivityTimestamp(now: Date): string {
    return `${now.toISOString().slice(11, 19)}Z`;
}

export function activityFromSessionEvent(
    label: "Worker" | "Verifier",
    event: AgentSessionEvent,
    now: Date = new Date(),
): string | undefined {
    if (event.type === "tool_execution_start") {
        const detail = toolActivityDetail(event.toolName, event.args);
        const suffix = detail === undefined ? "" : ` — ${detail}`;
        return `[${formatActivityTimestamp(now)}] ${label}: ${event.toolName}${suffix}`;
    }
    if (event.type === "tool_execution_end") {
        const duration = event.durationMs === undefined ? "" : ` in ${formatActivityDuration(event.durationMs)}`;
        const error = event.isError ? " (error)" : "";
        return `[${formatActivityTimestamp(now)}] ${label}: ${event.toolName} finished${duration}${error}`;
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

function extractBashExitCode(event: ToolResultEvent): number | null {
    if (!event.isError) return 0;
    const structured = event.structuredContent;
    if (structured && typeof structured === "object" && !Array.isArray(structured)) {
        const code = (structured as Record<string, unknown>).exit_code;
        if (typeof code === "number" && Number.isInteger(code)) return code;
    }
    return null;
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
        return { kind: "bash", command, exitCode: extractBashExitCode(event) };
    }
    return undefined;
}

async function createPiWorker(
    config: PiHostConfig,
    agentOptions: HostAgentOptions = {},
): Promise<WorkerAgent> {
    let disposed = false;
    const actionState: { current: WorkerAction[] } = { current: [] };

    const session = await createSubagentSession(config, {
        label: "Worker",
        systemPrompt: WORKER_SYSTEM_PROMPT,
        excludeTools: WORKER_DENY_TOOLS,
        onToolResult: (event) => {
            const action = actionFromToolResult(event);
            if (action) actionState.current.push(action);
        },
        onToolStart: agentOptions.onToolStart,
        onActivity: agentOptions.onActivity,
        onWarning: agentOptions.onWarning,
    });
    const activeTools = session.getActiveToolNames();
    if (
        WORKER_DENY_TOOLS.some((name) => activeTools.includes(name)) ||
        BASE_REQUIRED_TOOLS.some((name) => !activeTools.includes(name))
    ) {
        session.dispose();
        throw new Error("Worker session did not activate the expected implementation tool set.");
    }
    const sessionErrors = trackSessionErrors(session);

    return {
        async prompt(text, signal) {
            actionState.current = [];
            sessionErrors.clear();
            try {
                await promptWithAbort(session, text, signal);
                if (signal?.aborted) throw new Error("Task aborted.");
                const failure = sessionErrors.get();
                if (failure) {
                    // A failed prompt has no authoritative handoff summary;
                    // omit partial current-run text and let the Lead inspect.
                    return {
                        text: "",
                        actions: [...actionState.current],
                        error: failure,
                    };
                }
                if (!sessionErrors.sawAssistantTurn()) {
                    return {
                        text: "",
                        actions: [...actionState.current],
                        error: "Worker run completed without an assistant turn.",
                    };
                }
                return {
                    text: sessionErrors.lastAssistantText(),
                    actions: [...actionState.current],
                };
            } catch (error) {
                if (signal?.aborted) throw error;
                return {
                    text: "",
                    actions: [...actionState.current],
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
    description: "Verification verdict.",
});

export const verdictSchema = Type.Object(
    {
        verdict: verdictValueSchema,
        report: Type.String({
            description: "Non-empty verification report.",
        }),
    },
    { additionalProperties: false },
);

export type VerdictParams = Static<typeof verdictSchema>;

export function toVerifierReport(params: VerdictParams): VerifierReport {
    const report = params.report.trim();
    if (!report) {
        throw new Error("submit_verdict requires a non-empty report.");
    }
    return params.verdict === "clean" ? { summary: report } : { changeRequest: report };
}

function fallbackVerifierReport(): VerifierReport {
    return {
        summary: "The Verifier finished without calling submit_verdict.",
        protocolError: "The Verifier did not submit a structured verdict after one recovery prompt.",
    };
}

const VERDICT_RECOVERY_PROMPT =
    'You ended the verification turn without calling submit_verdict. Call submit_verdict now with verdict ("clean" or "changes_requested") and report. Do not perform additional review or other tool calls.';

async function createPiVerifier(
    config: PiHostConfig,
    agentOptions: HostAgentOptions = {},
): Promise<VerifierAgent> {
    let captured: VerifierReport | undefined;
    let disposed = false;

    const submitVerdictTool: ToolDefinition<typeof verdictSchema, VerifierReport> = {
        name: "submit_verdict",
        label: "Submit Verification Report",
        description: "Submit the final verification verdict and end this review pass.",
        executionMode: "sequential",
        parameters: verdictSchema,
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        async execute(_toolCallId, params: VerdictParams) {
            // A later call replaces an earlier batched/premature verdict; only
            // the final report from this verification pass is returned.
            captured = toVerifierReport(params);
            return {
                content: [{ type: "text", text: "Verification report recorded." }],
                details: captured,
                // A valid verdict ends the current turn; the session remains warm
                // for the next verification pass.
                terminate: true,
            };
        },
    };

    const session = await createSubagentSession(config, {
        label: "Verifier",
        systemPrompt: VERIFIER_SYSTEM_PROMPT,
        excludeTools: VERIFIER_DENY_TOOLS,
        extraTools: [submitVerdictTool],
        onToolStart: agentOptions.onToolStart,
        onActivity: agentOptions.onActivity,
        onWarning: agentOptions.onWarning,
    });
    const activeTools = session.getActiveToolNames();
    const toolSetError = verifierToolSetError(activeTools);
    if (toolSetError) {
        session.dispose();
        throw new Error(toolSetError);
    }
    const sessionErrors = trackSessionErrors(session);
    session.subscribe((event) => {
        if (event.type === "turn_start") captured = undefined;
    });

    return {
        async verify(promptText, signal) {
            captured = undefined;
            sessionErrors.clear();
            await promptWithAbort(session, promptText, signal);
            if (signal?.aborted) throw new Error("Task aborted.");
            const firstFailure = sessionErrors.get();
            if (firstFailure) throw new Error(`Verifier run failed: ${firstFailure}`);
            if (!sessionErrors.sawAssistantTurn()) {
                throw new Error("Verifier run completed without an assistant turn.");
            }
            if (!captured) {
                sessionErrors.clear();
                await promptWithAbort(session, VERDICT_RECOVERY_PROMPT, signal);
                if (signal?.aborted) throw new Error("Task aborted.");
                const recoveryFailure = sessionErrors.get();
                if (recoveryFailure) throw new Error(`Verifier run failed: ${recoveryFailure}`);
                if (!sessionErrors.sawAssistantTurn()) {
                    throw new Error("Verifier recovery completed without an assistant turn.");
                }
            }
            return captured ?? fallbackVerifierReport();
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            session.dispose();
        },
    };
}

export async function createPiHost(
    ctx: ExtensionContext,
    leadTools?: LeadToolsSource,
): Promise<AgentHost> {
    const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
    const config: PiHostConfig = {
        cwd: ctx.cwd,
        model: ctx.model,
        thinkingLevel: ctx.thinkingLevel,
        modelRuntime,
        projectTrusted: ctx.isProjectTrusted(),
        onWarning: (message) => {
            const activeCtx = leadTools?.getActiveToolContext() ?? ctx;
            if (activeCtx.hasUI) activeCtx.ui.notify(message, "warning");
            else console.warn(`[coo] ${message}`);
        },
        leadTools,
    };
    return {
        createWorker: (options) => createPiWorker(config, options),
        createVerifier: (options) => createPiVerifier(config, options),
    };
}
