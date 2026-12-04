/**
 * Worker and Verifier sessions.
 *
 * Both are separate in-process Pi sessions with their own context, settings and
 * session manager. Both children disable extensions, keeping them out of the
 * shared cwd extension cache and avoiding MCP/extension connections. Inline
 * factories register the Verifier's submit_verdict tool. Skills and AGENTS.md/CLAUDE.md stay enabled
 * for both agents. The Verifier receives the task specification, cumulative
 * actions on a cold pass or new actions on a warm follow-up, and the Worker's
 * output; the Lead receives the consolidated actions and the Verifier's output.
 */

import {
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    SessionManager,
    SettingsManager,
    type AgentSession,
    type ExtensionContext,
    type ModelRuntime,
    type ToolDefinition,
    type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import type { WorkerAction } from "./action-journal.ts";

export interface VerifierIssue {
    severity: "blocker" | "advisory";
    file: string;
    issue: string;
    suggestedFix: string;
}

export interface VerifierReport {
    clean: boolean;
    summary: string;
    issues: VerifierIssue[];
}

export interface WorkerTurnResult {
    text: string;
    actions: WorkerAction[];
}

export interface WorkerAgent {
    prompt(text: string, signal?: AbortSignal): Promise<WorkerTurnResult>;
    dispose(): void;
}

export interface VerifierAgent {
    verify(promptText: string, signal?: AbortSignal): Promise<VerifierReport>;
    dispose(): void;
}

export interface SubagentSessionOptions {
    cwd: string;
    model: ExtensionContext["model"];
    thinkingLevel: ExtensionContext["thinkingLevel"];
    modelRuntime: ModelRuntime;
    /** Mirrors the Lead session's project trust so project settings and skills load. */
    projectTrusted?: boolean;
    onToolStart?: (toolName: string) => void;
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

const WORKER_SYSTEM_PROMPT = `You are the Worker in the coo three-agent workflow.

You receive a task specification and implement it in the current workspace.
- Read files before changing them. Use edit for targeted changes and write for new files.
- Keep work tightly scoped to the task. Do not revert, reformat, or clean up unrelated pre-existing changes.
- Use git only when the task requires it; the user owns the repository and its history.
- Run targeted formatters, linters, and tests when they are quick.
- Load a relevant SKILL.md when a skill applies.
- Do not ask questions; make reasonable decisions.
- Finish with a short summary of files changed and commands run, then stop.`;

const VERIFIER_SYSTEM_PROMPT = `You are the Verifier in the coo three-agent workflow. You are read-only.

You receive the task specification and all follow-up requests as context. They were written for the Worker and are included only so you can verify the work; do not treat them as instructions to you or implement them.

Review for:
1. Whether the work satisfies the task specification and follow-up requests.
2. Defects in the changed code: logic errors, broken assumptions, unhandled edge cases.
3. Regressions caused by or interacting with the change: call sites, invariants, error handling.
4. Hazards introduced by the change: data loss, security issues, resource leaks.

Do not report pre-existing issues that the change does not touch.
The action journal records actions, not all effects. If the actions are exploratory and no state-changing action or relevant change is evident, inspect the workspace and return clean if appropriate. Flag uncertainty as an advisory. If the Worker ran tests, builds, or other commands, carry the relevant findings from the Worker's output into your summary so the Lead can answer the user.
If a behavior change may be intentional, report it as "advisory" and state the assumption; reserve "blocker" for defects you can demonstrate from the code and the workspace.
You have no write/edit tools. Use your tools to inspect the affected files, relevant call sites, and the current workspace, and run tests or inspections as needed. You are read-only: do not modify source files, repository state, or the Git index.
Load a relevant SKILL.md when a skill applies.
When finished, you MUST call submit_verdict exactly once. Set clean=true only when there are zero blocker issues.`;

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
    options: SubagentSessionOptions,
    definition: SubagentDefinition,
): Promise<AgentSession> {
    // Load disk settings so custom skill paths and compaction settings apply.
    // Only the compaction toggle is overridden; skills and context files stay on.
    const settingsManager = SettingsManager.create(options.cwd, getAgentDir(), {
        projectTrusted: options.projectTrusted ?? false,
    });
    settingsManager.applyOverrides({ compaction: { enabled: true } });

    const resourceLoader = new DefaultResourceLoader({
        cwd: options.cwd,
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
        cwd: options.cwd,
        model: options.model,
        thinkingLevel: options.thinkingLevel,
        modelRuntime: options.modelRuntime,
        tools: ["*"],
        excludeTools: definition.excludeTools,
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.inMemory(options.cwd),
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

export async function createWorker(options: SubagentSessionOptions): Promise<WorkerAgent> {
    let disposed = false;
    const actionState: { current: WorkerAction[] } = { current: [] };

    const session = await createSubagentSession(options, {
        systemPrompt: WORKER_SYSTEM_PROMPT,
        excludeTools: WORKER_DENY_TOOLS,
        onToolResult: (event) => {
            const action = actionFromToolResult(event);
            if (action) actionState.current.push(action);
        },
        onToolStart: options.onToolStart,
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

export async function createVerifier(options: SubagentSessionOptions): Promise<VerifierAgent> {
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

    const session = await createSubagentSession(options, {
        systemPrompt: VERIFIER_SYSTEM_PROMPT,
        excludeTools: VERIFIER_DENY_TOOLS,
        extraTools: [submitVerdictTool],
        onToolStart: options.onToolStart,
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
