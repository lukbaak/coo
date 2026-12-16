import type { WorkerAction } from "./action-journal.ts";

export interface SubagentCallbacks {
    onToolStart?: (toolName: string) => void;
    onActivity?: (message: string) => void;
    onWarning?: (message: string) => void;
}

export interface WorkerPromptResult {
    text: string;
    actions: WorkerAction[];
    error?: string;
}

export interface WorkerAgent {
    prompt(promptText: string, signal?: AbortSignal): Promise<WorkerPromptResult>;
    dispose(): void;
}

export interface VerifierReport {
    summary?: string;
    changeRequest?: string;
    protocolError?: string;
}

export interface VerifierAgent {
    verify(promptText: string, signal?: AbortSignal): Promise<VerifierReport>;
    dispose(): void;
}

export interface AgentHost {
    createWorker(options?: SubagentCallbacks): Promise<WorkerAgent>;
    createVerifier(options?: SubagentCallbacks): Promise<VerifierAgent>;
}
