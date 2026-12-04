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
}

interface SubagentDefinition {
    systemPrompt: string;
    excludeTools?: string[];
    extraTools?: Array<ToolDefinition<any, any, any>>;
    onToolResult?: (event: ToolResultEvent) => void;
    onToolStart?: (toolName: string) => void;
}

const WORKER_DENY_TOOLS = ["coo_start_task", "coo_followup_task", "submit_verdict"];
const VERIFIER_DENY_TOOLS = ["write", "edit", "coo_start_task", "coo_followup_task"];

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

async function createSubagentSession(
    config: PiHostConfig,
    definition: SubagentDefinition,
): Promise<AgentSession> {
    // Load disk settings so custom skill paths and compaction settings apply.
    // Only the compaction toggle is overridden; skills and context files stay on.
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

    try {
        await session.bindExtensions({});
    } catch (error) {
        session.dispose();
        throw error;
    }

    return session;
}

function resultText(event: ToolResultEvent): string {
    return event.content
        .filter((block): block is { type: "text"; text: string } => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

function extractBashExitCode(event: ToolResultEvent): number | null {
    if (!event.isError) return 0;
    const matches = [...resultText(event).matchAll(/Command exited with code (\d+)/g)];
    const last = matches.at(-1);
    return last?.[1] ? Number(last[1]) : null;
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

    return {
        async prompt(text, signal) {
            actionState.current = [];
            await promptWithAbort(session, text, signal);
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
    clean: Type.Boolean({
        description: "true only when zero blocker issues remain.",
    }),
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

function fallbackVerifierReport(lastText: string | undefined): VerifierReport {
    const detail = lastText?.trim().slice(0, 600);
    return {
        clean: false,
        summary: detail
            ? `The Verifier finished without calling submit_verdict. Last text: ${detail}`
            : "The Verifier finished without calling submit_verdict.",
        issues: [
            {
                severity: "blocker",
                file: "(verifier)",
                issue: "The verifier did not submit a structured verdict.",
                suggestedFix: "Re-run verification and require a submit_verdict call.",
            },
        ],
    };
}

async function createPiVerifier(
    config: PiHostConfig,
    agentOptions: HostAgentOptions = {},
): Promise<VerifierAgent> {
    let captured: VerifierReport | undefined;
    let disposed = false;

    const submitVerdictTool: ToolDefinition<typeof verdictSchema, VerifierReport> = {
        name: "submit_verdict",
        label: "Submit Verification Report",
        description: "Call once after code review to submit the structured pass/fail report.",
        promptSnippet: "Submit the final verification verdict",
        parameters: verdictSchema,
        async execute(_toolCallId, params: VerdictParams) {
            if (captured) {
                throw new Error("A verdict was already submitted. Do not call submit_verdict again.");
            }
            const hasBlocker = params.issues.some((issue) => issue.severity === "blocker");
            if (params.clean && hasBlocker) {
                throw new Error("clean=true is invalid when a blocker issue is present. Set clean=false or downgrade the issue.");
            }
            if (!params.clean && !hasBlocker) {
                throw new Error("clean=false requires at least one issue with severity 'blocker'.");
            }
            const isClean = params.clean && !hasBlocker;
            captured = {
                clean: isClean,
                summary: params.summary,
                issues: params.issues,
            };
            return {
                content: [{ type: "text", text: "Verification report recorded." }],
                details: captured,
                terminate: isClean,
            };
        },
    };

    const session = await createSubagentSession(config, {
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

    return {
        async verify(promptText, signal) {
            captured = undefined;
            await promptWithAbort(session, promptText, signal);
            return captured ?? fallbackVerifierReport(session.getLastAssistantText());
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            session.dispose();
        },
    };
}

export async function createPiHost(ctx: ExtensionContext): Promise<AgentHost> {
    const modelRuntime = await ModelRuntime.create();
    const config: PiHostConfig = {
        cwd: ctx.cwd,
        model: ctx.model,
        thinkingLevel: ctx.thinkingLevel,
        modelRuntime,
        projectTrusted: ctx.isProjectTrusted(),
    };
    return {
        createWorker: (options) => createPiWorker(config, options),
        createVerifier: (options) => createPiVerifier(config, options),
    };
}
