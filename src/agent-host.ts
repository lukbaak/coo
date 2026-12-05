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
    /** Receives completed assistant text and tool-start activity for this agent. */
    onActivity?: (message: string) => void;
    /** Receives context/verification warnings for this agent. */
    onWarning?: (message: string) => void;
}

export interface WorkerTurnResult {
    text: string;
    actions: WorkerAction[];
    /** Set when the Worker run failed; actions contains what was recorded. */
    error?: string;
}

export interface WorkerAgent {
    prompt(text: string, signal?: AbortSignal): Promise<WorkerTurnResult>;
    dispose(): void;
}

export interface VerifierReport {
    /** Final summary for the Lead when no changes are requested. */
    summary?: string;
    /** Text instructions for the Worker when changes are requested. */
    changeRequest?: string;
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
