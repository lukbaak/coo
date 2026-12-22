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

export interface AgentModelIdentity {
    provider: string;
    id: string;
}

export interface LeadVerifierModelSelection {
    model: AgentModelIdentity | undefined;
    thinkingLevel: string | undefined;
    overrides: {
        modelPattern?: string;
        thinkingLevel?: string;
    };
}

export interface LeadVerifierAgent {
    review(promptText: string, signal?: AbortSignal): Promise<string>;
    applyModelSelection(selection: LeadVerifierModelSelection): Promise<void>;
    dispose(): void;
}

export interface AgentHost {
    createWorker(options?: SubagentCallbacks): Promise<WorkerAgent>;
    createVerifier(options?: SubagentCallbacks): Promise<VerifierAgent>;
    createLeadVerifier(options?: SubagentCallbacks): Promise<LeadVerifierAgent>;
}
