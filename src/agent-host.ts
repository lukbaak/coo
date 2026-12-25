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

export interface ReviewerReport {
    summary?: string;
    changeRequest?: string;
    protocolError?: string;
}

export interface ReviewerAgent {
    review(promptText: string, signal?: AbortSignal): Promise<ReviewerReport>;
    dispose(): void;
}

export interface AgentModelIdentity {
    provider: string;
    id: string;
}

export interface ResponseReviewerModelSelection {
    model: AgentModelIdentity | undefined;
    thinkingLevel: string | undefined;
    overrides: {
        modelPattern?: string;
        thinkingLevel?: string;
    };
}

export interface ResponseReviewerAgent {
    review(promptText: string, signal?: AbortSignal): Promise<string>;
    applyModelSelection(selection: ResponseReviewerModelSelection): Promise<void>;
    dispose(): void;
}

export interface AgentHost {
    createWorker(options?: SubagentCallbacks): Promise<WorkerAgent>;
    createReviewer(options?: SubagentCallbacks): Promise<ReviewerAgent>;
    createResponseReviewer(options?: SubagentCallbacks): Promise<ResponseReviewerAgent>;
}
