import type { WorkerAction } from "./action-journal.ts";

export interface HostAgentOptions {
    onToolStart?: (toolName: string) => void;
    onActivity?: (message: string) => void;
    onWarning?: (message: string) => void;
}

export interface WorkerTurnResult {
    text: string;
    actions: WorkerAction[];
    error?: string;
}

export interface WorkerAgent {
    prompt(text: string, signal?: AbortSignal): Promise<WorkerTurnResult>;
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
    createWorker(options?: HostAgentOptions): Promise<WorkerAgent>;
    createVerifier(options?: HostAgentOptions): Promise<VerifierAgent>;
}
