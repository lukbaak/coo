/**
 * Host-neutral contract between the coo orchestration loop and the agent
 * runtime that supplies the Worker and Verifier sessions.
 *
 * The loop and report know only these types. Pi implements them in pi-host.ts;
 * a DSH adapter can implement the same contract with its subagent service.
 */

import type { WorkerAction } from "./action-journal.ts";

export interface HostAgentOptions {
    onToolStart?: (toolName: string) => void;
}

export interface WorkerTurnResult {
    text: string;
    actions: WorkerAction[];
}

export interface WorkerAgent {
    prompt(text: string, signal?: AbortSignal): Promise<WorkerTurnResult>;
    dispose(): void;
}

export interface VerifierIssue {
    severity: "blocker" | "advisory";
    file: string;
    issue: string;
    suggestedFix: string;
}

export interface VerifierReport {
    summary: string;
    issues: VerifierIssue[];
    /**
     * Set when the Verifier failed its output protocol. The orchestrator treats
     * this as a delegation failure, not as a code defect.
     */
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
