/**
 * Pi host adapter for the Worker and Verifier sessions.
 *
 * Both are separate in-process Pi sessions with their own context, settings and
 * session manager. Both children disable extensions, keeping them out of the
 * shared cwd extension cache and avoiding MCP/extension connections. Inline
 * factories register the Verifier's submit_verdict tool. Skills and
 * AGENTS.md/CLAUDE.md stay enabled for both agents.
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
    type ExtensionContext,
    type ToolDefinition,
    type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { WorkerAction } from "./action-journal.ts";
import { VERIFIER_SYSTEM_PROMPT, WORKER_SYSTEM_PROMPT } from "./prompts.ts";
import type {
    AgentHost,
    HostAgentOptions,
    VerifierAgent,
    VerifierReport,
    WorkerAgent,
} from "./agent-host.ts";

export interface PiHostConfig {
    cwd: string;
    model: ExtensionContext["model"];
    thinkingLevel: ExtensionContext["thinkingLevel"];
    modelRuntime: ModelRuntime;
    /** Mirrors the Lead session's project trust so project settings and skills load. */
    projectTrusted: boolean;
    onWarning: (message: string) => void;
}

interface SubagentDefinition {
    label: "Worker" | "Verifier";
    systemPrompt: string;
    appendSystemPrompt?: string[];
    excludeTools?: string[];
    extraTools?: Array<ToolDefinition<any, any, any>>;
    onToolResult?: (event: ToolResultEvent) => void;
    onToolStart?: (toolName: string) => void;
    onActivity?: (message: string) => void;
    onWarning?: (message: string) => void;
}

const WORKER_DENY_TOOLS = ["coo_start_task", "coo_followup_task", "submit_verdict", "powershell"];
const VERIFIER_DENY_TOOLS = ["write", "edit", "powershell", "coo_start_task", "coo_followup_task"];

const PI_WORKER_TOOL_GUIDANCE = [
    "- Use `read` instead of `cat` or `sed`; use `grep`, `find`, and `ls` instead of `bash` for searching and listing files.",
    "- Use `edit` for targeted changes (batching edits to one file in a single call) and `write` only for new files or complete rewrites.",
].join("\n");

const PI_VERIFIER_TOOL_GUIDANCE =
    "- Use `read` instead of `cat` or `sed`; use `grep`, `find`, and `ls` instead of `bash` for searching and listing files.";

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

async function createSubagentSession(
    config: PiHostConfig,
    definition: SubagentDefinition,
): Promise<AgentSession> {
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
        appendSystemPromptOverride: () => definition.appendSystemPrompt ?? [],
        extensionFactories: [
            (pi) => {
                for (const tool of definition.extraTools ?? []) pi.registerTool(tool);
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
            warning = `${definition.label} context overflow compaction started; context, possibly including the current input, may be summarized.`;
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

export function activityFromSessionEvent(
    label: "Worker" | "Verifier",
    event: AgentSessionEvent,
): string | undefined {
    if (event.type === "tool_execution_start") {
        return `${label}: ${event.toolName}`;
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
        appendSystemPrompt: [PI_WORKER_TOOL_GUIDANCE],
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
    const required = ["read", "write", "edit", "bash", "grep", "find", "ls"];
    if (
        WORKER_DENY_TOOLS.some((name) => activeTools.includes(name)) ||
        required.some((name) => !activeTools.includes(name))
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
    description:
        'Verification verdict. Provide `verdict` before `report`. Use "clean" when no qualifying defects remain; use "changes_requested" when blocking defects must be fixed.',
});

export const verdictSchema = Type.Object(
    {
        verdict: verdictValueSchema,
        report: Type.String({
            description:
                'When verdict is "clean": concise verification summary for the Lead (what was verified, checks run, notable decisions, unverified assumptions). When verdict is "changes_requested": self-contained fix instructions for the Worker covering every blocking defect with exact file:line or command evidence and trigger conditions.',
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
    'You ended the verification turn without calling submit_verdict. Call submit_verdict now with verdict ("clean" or "changes_requested") and report. Do not perform additional review or tool calls.';

async function createPiVerifier(
    config: PiHostConfig,
    agentOptions: HostAgentOptions = {},
): Promise<VerifierAgent> {
    let captured: VerifierReport | undefined;
    let disposed = false;

    const submitVerdictTool: ToolDefinition<typeof verdictSchema, VerifierReport> = {
        name: "submit_verdict",
        label: "Submit Verification Report",
        description:
            "Submit the final verification verdict. Call once as your sole final tool call after completing all inspection and checks; this ends your turn.",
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
        appendSystemPrompt: [PI_VERIFIER_TOOL_GUIDANCE],
        excludeTools: VERIFIER_DENY_TOOLS,
        extraTools: [submitVerdictTool],
        onToolStart: agentOptions.onToolStart,
        onActivity: agentOptions.onActivity,
        onWarning: agentOptions.onWarning,
    });
    const activeTools = session.getActiveToolNames();
    const required = ["read", "bash", "grep", "find", "ls", "submit_verdict"];
    if (
        required.some((name) => !activeTools.includes(name)) ||
        VERIFIER_DENY_TOOLS.some((name) => activeTools.includes(name))
    ) {
        session.dispose();
        throw new Error("Verifier session did not activate the expected read-only tool set.");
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

export async function createPiHost(ctx: ExtensionContext): Promise<AgentHost> {
    const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
    const config: PiHostConfig = {
        cwd: ctx.cwd,
        model: ctx.model,
        thinkingLevel: ctx.thinkingLevel,
        modelRuntime,
        projectTrusted: ctx.isProjectTrusted(),
        onWarning: (message) => {
            if (ctx.hasUI) ctx.ui.notify(message, "warning");
            else console.warn(`[coo] ${message}`);
        },
    };
    return {
        createWorker: (options) => createPiWorker(config, options),
        createVerifier: (options) => createPiVerifier(config, options),
    };
}
