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
    excludeTools?: string[];
    extraTools?: Array<ToolDefinition<any, any, any>>;
    onToolResult?: (event: ToolResultEvent) => void;
    onToolStart?: (toolName: string) => void;
}

const WORKER_DENY_TOOLS = ["coo_start_task", "coo_followup_task", "submit_verdict", "powershell"];
const VERIFIER_DENY_TOOLS = ["write", "edit", "powershell", "coo_start_task", "coo_followup_task"];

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
}

/**
 * Record the last assistant turn's provider error. Pi resolves prompt() after
 * an error, so callers check this state after each prompt.
 */
function trackSessionErrors(session: AgentSession): SessionErrorState {
    let lastError: string | undefined;
    session.subscribe((event) => {
        if (event.type !== "turn_end" || event.message.role !== "assistant") return;
        lastError =
            event.message.stopReason === "error"
                ? (event.message.errorMessage ?? "The model provider returned an error.")
                : undefined;
    });
    return {
        clear() {
            lastError = undefined;
        },
        get() {
            return lastError;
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
        appendSystemPromptOverride: () => [],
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
    session.subscribe((event) => {
        if (event.type === "compaction_start" && event.reason === "overflow") {
            config.onWarning(
                `${definition.label} context overflow compaction started; context, possibly including the current input, may be summarized.`,
            );
        } else if (event.type === "compaction_end" && event.errorMessage) {
            config.onWarning(`${definition.label} context compaction failed: ${event.errorMessage}`);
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
            await promptWithAbort(session, text, signal);
            const failure = sessionErrors.get();
            if (failure) throw new Error(`Worker run failed: ${failure}`);
            return {
                text: session.getLastAssistantText() ?? "",
                actions: [...actionState.current],
            };
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            session.dispose();
        },
    };
}

const severitySchema = Type.Unsafe<"blocker" | "advisory">({
    type: "string",
    enum: ["blocker", "advisory"],
});

const verdictSchema = Type.Object({
    summary: Type.String({ description: "Concise overall assessment." }),
    issues: Type.Array(
        Type.Object({
            severity: severitySchema,
            file: Type.String(),
            issue: Type.String(),
            suggestedFix: Type.String(),
        }),
    ),
});

type VerdictParams = Static<typeof verdictSchema>;

function fallbackVerifierReport(): VerifierReport {
    return {
        summary: "The Verifier finished without calling submit_verdict.",
        issues: [],
        protocolError: "The Verifier did not submit a structured verdict after one recovery prompt.",
    };
}

const VERDICT_RECOVERY_PROMPT =
    "You ended the verification turn without calling submit_verdict. Call submit_verdict now with your final structured report. Do not do more review unless a required check is still running.";

async function createPiVerifier(
    config: PiHostConfig,
    agentOptions: HostAgentOptions = {},
): Promise<VerifierAgent> {
    let captured: VerifierReport | undefined;
    let disposed = false;

    const submitVerdictTool: ToolDefinition<typeof verdictSchema, VerifierReport> = {
        name: "submit_verdict",
        label: "Submit Verification Report",
        description: "Call once after code review to submit the structured blocker/advisory report.",
        parameters: verdictSchema,
        async execute(_toolCallId, params: VerdictParams) {
            if (captured) {
                throw new Error("A verdict was already submitted. Do not call submit_verdict again.");
            }
            captured = {
                summary: params.summary,
                issues: params.issues,
            };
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

    return {
        async verify(promptText, signal) {
            captured = undefined;
            sessionErrors.clear();
            await promptWithAbort(session, promptText, signal);
            const firstFailure = sessionErrors.get();
            if (firstFailure) throw new Error(`Verifier run failed: ${firstFailure}`);
            if (!captured) {
                sessionErrors.clear();
                await promptWithAbort(session, VERDICT_RECOVERY_PROMPT, signal);
                const recoveryFailure = sessionErrors.get();
                if (recoveryFailure) throw new Error(`Verifier run failed: ${recoveryFailure}`);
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
