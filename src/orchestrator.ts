import {
    dedupeActions,
    formatActionJournal,
    type WorkerAction,
} from "./action-journal.ts";
import type {
    AgentHost,
    SubagentCallbacks,
    VerifierAgent,
    VerifierReport,
    WorkerAgent,
    WorkerPromptResult,
} from "./agent-host.ts";

const DEFAULT_MAX_ROUNDS = 20;

export type DelegationStatus = "verified_clean" | "no_changes" | "max_rounds_reached" | "worker_error" | "verification_error";

export interface ActiveTaskSession {
    currentTask: string;
    journal: WorkerAction[];
    worker: WorkerAgent;
    followupCount: number;
    hasReviewed?: boolean;
    warnings: string[];
    onStatus?: (message: string) => void;
    onActivity?: (message: string) => void;
    createVerifier: VerifierFactory;
}

export interface DelegationOutcome {
    status: DelegationStatus;
    rounds: number;
    freshPasses: number;
    actions: WorkerAction[];
    workerOutput: string;
    verifierSummary: string;
    changeRequest?: string;
    warnings: string[];
    error?: string;
}

export interface StartTaskParameters {
    task: string;
}

export type VerifierFactory = (options?: SubagentCallbacks) => Promise<VerifierAgent>;

export interface InnerLoopOptions {
    maxRounds?: number;
    verifierFactory?: VerifierFactory;
    onActivity?: (message: string) => void;
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new Error("Task aborted.");
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function formatActivityEntry(label: string, text: string): string {
    return text.includes("\n") ? `${label}:\n${text}` : `${label}: ${text}`;
}

export function formatFollowupWorkerPrompt(followupInstructions: string): string {
    return [
        "Follow-up instructions from the Lead:",
        "",
        "<lead_followup>",
        followupInstructions,
        "</lead_followup>",
    ].join("\n");
}

function formatVerifierPrompt(
    passKind: "initial" | "followup",
    actions: WorkerAction[],
    workerTask: string,
    workerOutput: string,
): string {
    const header =
        passKind === "followup"
            ? "# Follow-Up Verification\nThe Worker responded to your previous review."
            : "# Verification Pass";

    const sections = [header];
    if (passKind !== "followup") {
        sections.push(["<worker_task>", workerTask, "</worker_task>"].join("\n"));
    }
    sections.push(
        [
            "Worker self-report:",
            "<worker_output>",
            workerOutput.trim() || "(no output)",
            "</worker_output>",
        ].join("\n"),
    );
    const actionsLabel =
        passKind === "followup"
            ? "Recorded Worker actions in this round:"
            : "Recorded Worker actions:";
    sections.push(
        [
            actionsLabel,
            "<worker_actions>",
            formatActionJournal(dedupeActions(actions)),
            "</worker_actions>",
        ].join("\n"),
    );
    return sections.join("\n\n");
}

function changeRequestPrompt(changeRequest: string, isReplacementVerifier: boolean): string {
    const intro = isReplacementVerifier
        ? "A fresh Verifier (with no prior review history) requested changes:"
        : "The Verifier requested changes:";
    const guidance = isReplacementVerifier
        ? "Fix valid issues. Keep intentional decisions you already justified unless new evidence warrants changing them; if an item is invalid or conflicts with the task, leave it unchanged and explain why with concrete evidence."
        : "Fix valid issues. If an item is invalid or conflicts with the task, leave it unchanged and explain why with concrete evidence.";
    return [
        intro,
        "",
        "<verifier_change_request>",
        changeRequest,
        "</verifier_change_request>",
        "",
        guidance,
    ].join("\n");
}

function changeRequestFromReport(report: VerifierReport, label: string): string | undefined {
    if (report.protocolError) {
        throw new Error(`${label} protocol failure: ${report.protocolError}`);
    }
    const summary = report.summary?.trim();
    const changeRequest = report.changeRequest?.trim();
    if (!summary && !changeRequest) {
        throw new Error(`${label} returned neither a summary nor a changeRequest.`);
    }
    if (summary && changeRequest) {
        throw new Error(`${label} returned both a summary and a changeRequest.`);
    }
    return changeRequest || undefined;
}

function makeDelegationOutcome(
    status: DelegationStatus,
    rounds: number,
    freshPasses: number,
    actions: WorkerAction[],
    workerOutput: string,
    verifierSummary: string,
    changeRequest: string | undefined,
    warnings: string[],
    error?: string,
): DelegationOutcome {
    return {
        status,
        rounds,
        freshPasses,
        actions: dedupeActions(actions),
        workerOutput,
        verifierSummary,
        changeRequest,
        warnings: [...warnings],
        error,
    };
}

export async function runInnerWorkerVerifierLoop(
    taskSession: ActiveTaskSession,
    initialWorkerPrompt: string,
    onStatus?: (message: string) => void,
    signal?: AbortSignal,
    options: InnerLoopOptions = {},
): Promise<DelegationOutcome> {
    const maxRounds = Math.max(1, options.maxRounds ?? DEFAULT_MAX_ROUNDS);
    const makeVerifier = options.verifierFactory ?? taskSession.createVerifier;
    taskSession.journal.length = 0;
    taskSession.warnings.length = 0;
    let lastChangeRequest: string | undefined;
    const finishDelegation = (
        status: DelegationStatus,
        rounds: number,
        freshPasses: number,
        workerOutput: string,
        verifierSummary: string,
        error?: string,
    ): DelegationOutcome =>
        makeDelegationOutcome(
            status,
            rounds,
            freshPasses,
            taskSession.journal,
            workerOutput,
            verifierSummary,
            lastChangeRequest,
            taskSession.warnings,
            error,
        );

    let nextWorkerPrompt = initialWorkerPrompt;
    let freshPasses = 0;
    let currentVerifierRequestedChanges = false;
    let lastWorkerOutput = "";
    let verifierSummary = "";
    let currentVerifier: VerifierAgent | null = null;
    let currentVerifierHasReviewContext = false;
    const previousOnStatus = taskSession.onStatus;
    const previousOnActivity = taskSession.onActivity;
    taskSession.onStatus = onStatus;
    taskSession.onActivity = options.onActivity;
    const emitPhase = (message: string) => {
        onStatus?.(message);
        options.onActivity?.(message);
    };

    const getVerifier = async (): Promise<VerifierAgent> => {
        if (currentVerifier) return currentVerifier;
        const createdVerifier = await makeVerifier({
            onToolStart: (toolName) => onStatus?.(`Verifier: ${toolName}`),
            onActivity: options.onActivity,
            onWarning: (message) => taskSession.warnings.push(message),
        });
        currentVerifier = createdVerifier;
        currentVerifierHasReviewContext = false;
        currentVerifierRequestedChanges = false;
        return createdVerifier;
    };

    const disposeCurrentVerifier = (): void => {
        currentVerifier?.dispose();
        currentVerifier = null;
    };

    const resetVerifier = async (): Promise<VerifierAgent> => {
        disposeCurrentVerifier();
        currentVerifierHasReviewContext = false;
        currentVerifierRequestedChanges = false;
        return getVerifier();
    };

    try {
        for (let round = 1; round <= maxRounds; round += 1) {
            throwIfAborted(signal);

            emitPhase(`Round ${round}/${maxRounds}: Worker implementing...`);
            let workerResult: WorkerPromptResult;
            try {
                workerResult = await taskSession.worker.prompt(nextWorkerPrompt, signal);
                throwIfAborted(signal);
            } catch (error) {
                if (signal?.aborted) throw error;
                return finishDelegation(
                    "worker_error",
                    round,
                    freshPasses,
                    "",
                    verifierSummary,
                    errorText(error),
                );
            }
            const workerOutput = workerResult.text;
            lastWorkerOutput = workerOutput;

            const roundActions = workerResult.actions;
            taskSession.journal.push(...roundActions);
            if (workerResult.error) {
                return finishDelegation(
                    "worker_error",
                    round,
                    freshPasses,
                    "",
                    verifierSummary,
                    workerResult.error,
                );
            }

            if (!lastChangeRequest && roundActions.length === 0) {
                return finishDelegation(
                    "no_changes",
                    round,
                    freshPasses,
                    workerOutput,
                    verifierSummary,
                );
            }

            const isReplacementVerifier = !currentVerifierHasReviewContext && Boolean(taskSession.hasReviewed);
            try {
                const activeVerifier = await getVerifier();
                const verifierPrompt = formatVerifierPrompt(
                    currentVerifierHasReviewContext ? "followup" : "initial",
                    currentVerifierHasReviewContext ? roundActions : taskSession.journal,
                    taskSession.currentTask,
                    workerOutput,
                );
                emitPhase(`Round ${round}/${maxRounds}: Verifier reviewing...`);
                const report = await activeVerifier.verify(verifierPrompt, signal);
                currentVerifierHasReviewContext = true;
                throwIfAborted(signal);

                verifierSummary = report.summary?.trim() ?? "";
                const changeRequest = changeRequestFromReport(report, "Verifier");
                taskSession.hasReviewed = true;
                if (changeRequest) {
                    options.onActivity?.(formatActivityEntry("Verifier (changes requested)", changeRequest));
                    lastChangeRequest = changeRequest;
                    currentVerifierRequestedChanges = true;
                    nextWorkerPrompt = changeRequestPrompt(changeRequest, isReplacementVerifier);
                    continue;
                }
                options.onActivity?.(formatActivityEntry("Verifier (clean)", verifierSummary));
                lastChangeRequest = undefined;
            } catch (error) {
                if (signal?.aborted) throw error;
                return finishDelegation(
                    "verification_error",
                    round,
                    freshPasses,
                    workerOutput,
                    verifierSummary,
                    errorText(error),
                );
            }

            if (currentVerifierRequestedChanges) {
                freshPasses += 1;
                emitPhase(
                    `Round ${round}/${maxRounds}: Verifier reported clean. Running clean-slate confirmation pass...`,
                );
                try {
                    const freshVerifier = await resetVerifier();
                    const freshReport = await freshVerifier.verify(
                        formatVerifierPrompt(
                            "initial",
                            taskSession.journal,
                            taskSession.currentTask,
                            workerOutput,
                        ),
                        signal,
                    );
                    currentVerifierHasReviewContext = true;
                    throwIfAborted(signal);

                    verifierSummary = freshReport.summary?.trim() ?? "";
                    const freshChangeRequest = changeRequestFromReport(freshReport, "Fresh Verifier");
                    taskSession.hasReviewed = true;
                    if (freshChangeRequest) {
                        options.onActivity?.(
                            formatActivityEntry("Fresh Verifier (changes requested)", freshChangeRequest),
                        );
                        currentVerifierRequestedChanges = true;
                        lastChangeRequest = freshChangeRequest;
                        nextWorkerPrompt = changeRequestPrompt(freshChangeRequest, true);
                        continue;
                    }
                    options.onActivity?.(formatActivityEntry("Fresh Verifier (clean)", verifierSummary));
                    lastChangeRequest = undefined;
                } catch (error) {
                    if (signal?.aborted) throw error;
                    return finishDelegation(
                        "verification_error",
                        round,
                        freshPasses,
                        workerOutput,
                        verifierSummary,
                        errorText(error),
                    );
                }
            }

            return finishDelegation(
                "verified_clean",
                round,
                freshPasses,
                workerOutput,
                verifierSummary,
            );
        }

        return finishDelegation(
            "max_rounds_reached",
            maxRounds,
            freshPasses,
            lastWorkerOutput,
            verifierSummary,
        );
    } finally {
        disposeCurrentVerifier();
        taskSession.onStatus = previousOnStatus;
        taskSession.onActivity = previousOnActivity;
    }
}

export async function startNewTaskSession(
    host: AgentHost,
    parameters: StartTaskParameters,
    signal?: AbortSignal,
    onStatus?: (message: string) => void,
    onActivity?: (message: string) => void,
): Promise<{ taskSession: ActiveTaskSession; outcome: DelegationOutcome }> {
    const currentTask = parameters.task;
    throwIfAborted(signal);

    onStatus?.("Starting Worker...");
    onActivity?.("Starting Worker...");
    const warnings: string[] = [];
    let taskSession: ActiveTaskSession | undefined;
    const worker = await host.createWorker({
        onToolStart: (toolName) => taskSession?.onStatus?.(`Worker: ${toolName}`),
        onActivity: (message) => taskSession?.onActivity?.(message),
        onWarning: (message) => warnings.push(message),
    });

    taskSession = {
        currentTask,
        journal: [],
        worker,
        followupCount: 0,
        hasReviewed: false,
        warnings,
        createVerifier: (options) => host.createVerifier(options),
    };

    try {
        const outcome = await runInnerWorkerVerifierLoop(
            taskSession,
            ["<task>", currentTask, "</task>"].join("\n"),
            onStatus,
            signal,
            { onActivity },
        );
        return { taskSession, outcome };
    } catch (error) {
        worker.dispose();
        throw error;
    }
}

export async function followupTaskSession(
    taskSession: ActiveTaskSession,
    followupInstructions: string,
    signal?: AbortSignal,
    onStatus?: (message: string) => void,
    onActivity?: (message: string) => void,
): Promise<DelegationOutcome> {
    taskSession.followupCount += 1;
    taskSession.currentTask = followupInstructions;
    return runInnerWorkerVerifierLoop(
        taskSession,
        formatFollowupWorkerPrompt(followupInstructions),
        onStatus,
        signal,
        { onActivity },
    );
}
