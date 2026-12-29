import {
    dedupeFilePathsInActions,
    writeActionJournalFile,
    type ActionJournalFile,
    type WorkerAction,
} from "./action-journal.ts";
import type {
    AgentHost,
    SubagentCallbacks,
    ReviewerAgent,
    ReviewerReport,
    WorkerAgent,
    WorkerPromptResult,
} from "./agent-host.ts";

const DEFAULT_MAX_ROUNDS = 20;

export type DelegationStatus = "reviewed_clean" | "no_changes" | "max_rounds_reached" | "worker_error" | "review_error";

export interface ActiveTaskSession {
    currentTask: string;
    journal: WorkerAction[];
    worker: WorkerAgent;
    followupCount: number;
    hasReviewed?: boolean;
    warnings: string[];
    onStatus?: (message: string) => void;
    onActivity?: (message: string) => void;
    createReviewer: ReviewerFactory;
}

export interface DelegationOutcome {
    status: DelegationStatus;
    workerReviewerRounds: number;
    confirmationPasses: number;
    actions: WorkerAction[];
    actionRecordPath: string;
    workerOutput: string;
    reviewerSummary: string;
    changeRequest?: string;
    warnings: string[];
    error?: string;
}

export interface StartTaskParameters {
    task: string;
    actionJournalFile: ActionJournalFile;
}

export type ReviewerFactory = (options?: SubagentCallbacks) => Promise<ReviewerAgent>;

export interface InnerLoopOptions {
    maxRounds?: number;
    reviewerFactory?: ReviewerFactory;
    onActivity?: (message: string) => void;
    actionJournalFile: ActionJournalFile;
}

function taskAbortedError(stageDescription: string): Error {
    return new Error(`Task aborted ${stageDescription}.`);
}

function throwIfAborted(signal: AbortSignal | undefined, stageDescription: string): void {
    if (signal?.aborted) throw taskAbortedError(stageDescription);
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function formatActivityEntry(label: string, text: string): string {
    return text.includes("\n") ? `${label}:\n${text}` : `${label}: ${text}`;
}

export function formatInitialWorkerPrompt(task: string): string {
    return [
        "Carry out the delegated task.",
        "",
        "<task>",
        task,
        "</task>",
    ].join("\n");
}

export function formatFollowupWorkerPrompt(followupInstructions: string): string {
    return [
        "Carry out the Lead's follow-up brief.",
        "",
        "<lead_followup>",
        followupInstructions,
        "</lead_followup>",
    ].join("\n");
}

function formatReviewerPrompt(
    passKind: "initial" | "followup",
    actionRecordPath: string,
    workerTask: string,
    workerOutput: string,
): string {
    const header = passKind === "followup" ? "# Follow-Up Review" : "# Review Pass";
    const purpose =
        passKind === "followup"
            ? "Re-evaluate the Worker's result against <worker_task>."
            : "Review the Worker's result against <worker_task>.";

    const sections = [header, purpose];
    if (passKind !== "followup") {
        sections.push(["<worker_task>", workerTask, "</worker_task>"].join("\n"));
    }
    sections.push(
        [
            "<worker_output>",
            workerOutput.trim() || "(no output)",
            "</worker_output>",
        ].join("\n"),
    );
    sections.push(`Action record: ${actionRecordPath}`);
    return sections.join("\n\n");
}

function changeRequestPrompt(changeRequest: string, isReplacementReviewer: boolean): string {
    const purpose = isReplacementReviewer
        ? "A fresh Reviewer with no prior review history requested changes; take them into account."
        : "The Reviewer requested changes; take them into account.";
    return [
        purpose,
        "",
        "<reviewer_change_request>",
        changeRequest,
        "</reviewer_change_request>",
    ].join("\n");
}

function changeRequestFromReport(report: ReviewerReport, label: string): string | undefined {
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
    workerReviewerRounds: number,
    confirmationPasses: number,
    actions: WorkerAction[],
    actionRecordPath: string,
    workerOutput: string,
    reviewerSummary: string,
    changeRequest: string | undefined,
    warnings: string[],
    error?: string,
): DelegationOutcome {
    return {
        status,
        workerReviewerRounds,
        confirmationPasses,
        actions: dedupeFilePathsInActions(actions),
        actionRecordPath,
        workerOutput,
        reviewerSummary,
        changeRequest,
        warnings: [...warnings],
        error,
    };
}

export async function runInnerWorkerReviewerLoop(
    taskSession: ActiveTaskSession,
    initialWorkerPrompt: string,
    onStatus: ((message: string) => void) | undefined,
    signal: AbortSignal | undefined,
    options: InnerLoopOptions,
): Promise<DelegationOutcome> {
    const maxRounds = Math.max(1, options.maxRounds ?? DEFAULT_MAX_ROUNDS);
    const makeReviewer = options.reviewerFactory ?? taskSession.createReviewer;
    const actionRecordPath = options.actionJournalFile.relativePath;
    taskSession.journal.length = 0;
    taskSession.warnings.length = 0;
    await writeActionJournalFile(options.actionJournalFile, taskSession.journal);
    let pendingChangeRequest: string | undefined;
    const finishDelegation = (
        status: DelegationStatus,
        workerReviewerRounds: number,
        confirmationPasses: number,
        workerOutput: string,
        reviewerSummary: string,
        error?: string,
    ): DelegationOutcome =>
        makeDelegationOutcome(
            status,
            workerReviewerRounds,
            confirmationPasses,
            taskSession.journal,
            actionRecordPath,
            workerOutput,
            reviewerSummary,
            pendingChangeRequest,
            taskSession.warnings,
            error,
        );

    let nextWorkerPrompt = initialWorkerPrompt;
    let confirmationPasses = 0;
    let currentReviewerRequestedChanges = false;
    let lastWorkerOutput = "";
    let reviewerSummary = "";
    let currentReviewer: ReviewerAgent | null = null;
    let currentReviewerHasReviewContext = false;
    const previousOnStatus = taskSession.onStatus;
    const previousOnActivity = taskSession.onActivity;
    taskSession.onStatus = onStatus;
    taskSession.onActivity = options.onActivity;
    const emitPhase = (message: string) => {
        onStatus?.(message);
        options.onActivity?.(message);
    };

    const getReviewer = async (): Promise<ReviewerAgent> => {
        if (currentReviewer) return currentReviewer;
        const createdReviewer = await makeReviewer({
            onToolStart: (toolName) => onStatus?.(`Reviewer: ${toolName}`),
            onActivity: options.onActivity,
            onWarning: (message) => taskSession.warnings.push(message),
        });
        currentReviewer = createdReviewer;
        currentReviewerHasReviewContext = false;
        currentReviewerRequestedChanges = false;
        return createdReviewer;
    };

    const disposeCurrentReviewer = (): void => {
        currentReviewer?.dispose();
        currentReviewer = null;
    };

    const resetReviewer = async (): Promise<ReviewerAgent> => {
        disposeCurrentReviewer();
        currentReviewerHasReviewContext = false;
        currentReviewerRequestedChanges = false;
        return getReviewer();
    };

    try {
        for (let round = 1; round <= maxRounds; round += 1) {
            throwIfAborted(signal, "before Worker implementation");
            const respondingToChangeRequest = pendingChangeRequest !== undefined;
            pendingChangeRequest = undefined;

            emitPhase(`Round ${round}/${maxRounds}: Worker implementing...`);
            let workerResult: WorkerPromptResult;
            try {
                workerResult = await taskSession.worker.prompt(nextWorkerPrompt, signal);
            } catch (error) {
                if (signal?.aborted) throw taskAbortedError("during Worker implementation");
                return finishDelegation(
                    "worker_error",
                    round,
                    confirmationPasses,
                    "",
                    reviewerSummary,
                    errorText(error),
                );
            }
            throwIfAborted(signal, "before Reviewer pass");
            const workerOutput = workerResult.text;
            lastWorkerOutput = workerOutput;

            const roundActions = workerResult.actions;
            taskSession.journal.push(...roundActions);
            await writeActionJournalFile(options.actionJournalFile, taskSession.journal);
            if (workerResult.error) {
                return finishDelegation(
                    "worker_error",
                    round,
                    confirmationPasses,
                    "",
                    reviewerSummary,
                    workerResult.error,
                );
            }

            if (!respondingToChangeRequest && roundActions.length === 0) {
                return finishDelegation(
                    "no_changes",
                    round,
                    confirmationPasses,
                    workerOutput,
                    reviewerSummary,
                );
            }

            const isReplacementReviewer = !currentReviewerHasReviewContext && Boolean(taskSession.hasReviewed);
            let reviewerAbortStage = "during Reviewer pass";
            try {
                const activeReviewer = await getReviewer();
                const reviewerPrompt = formatReviewerPrompt(
                    currentReviewerHasReviewContext ? "followup" : "initial",
                    actionRecordPath,
                    taskSession.currentTask,
                    workerOutput,
                );
                emitPhase(`Round ${round}/${maxRounds}: Reviewer reviewing...`);
                const report = await activeReviewer.review(reviewerPrompt, signal);
                currentReviewerHasReviewContext = true;
                reviewerAbortStage = "after Reviewer pass";
                throwIfAborted(signal, reviewerAbortStage);

                const changeRequest = changeRequestFromReport(report, "Reviewer");
                const cleanSummary = report.summary?.trim() ?? "";
                taskSession.hasReviewed = true;
                if (changeRequest) {
                    options.onActivity?.(formatActivityEntry("Reviewer (changes requested)", changeRequest));
                    pendingChangeRequest = changeRequest;
                    currentReviewerRequestedChanges = true;
                    nextWorkerPrompt = changeRequestPrompt(changeRequest, isReplacementReviewer);
                    continue;
                }
                options.onActivity?.(formatActivityEntry("Reviewer (clean)", cleanSummary));
                if (!currentReviewerRequestedChanges) {
                    reviewerSummary = cleanSummary;
                }
            } catch (error) {
                if (signal?.aborted) throw taskAbortedError(reviewerAbortStage);
                return finishDelegation(
                    "review_error",
                    round,
                    confirmationPasses,
                    workerOutput,
                    reviewerSummary,
                    errorText(error),
                );
            }

            if (currentReviewerRequestedChanges) {
                confirmationPasses += 1;
                let confirmationAbortStage = "during clean-slate confirmation pass";
                emitPhase(
                    `Round ${round}/${maxRounds}: Reviewer reported clean. Running clean-slate confirmation pass...`,
                );
                try {
                    const freshReviewer = await resetReviewer();
                    const freshReport = await freshReviewer.review(
                        formatReviewerPrompt(
                            "initial",
                            actionRecordPath,
                            taskSession.currentTask,
                            workerOutput,
                        ),
                        signal,
                    );
                    currentReviewerHasReviewContext = true;
                    confirmationAbortStage = "after clean-slate confirmation pass";
                    throwIfAborted(signal, confirmationAbortStage);

                    const freshChangeRequest = changeRequestFromReport(freshReport, "Fresh Reviewer");
                    const freshCleanSummary = freshReport.summary?.trim() ?? "";
                    taskSession.hasReviewed = true;
                    if (freshChangeRequest) {
                        options.onActivity?.(
                            formatActivityEntry("Fresh Reviewer (changes requested)", freshChangeRequest),
                        );
                        currentReviewerRequestedChanges = true;
                        pendingChangeRequest = freshChangeRequest;
                        nextWorkerPrompt = changeRequestPrompt(freshChangeRequest, true);
                        continue;
                    }
                    reviewerSummary = freshCleanSummary;
                    options.onActivity?.(formatActivityEntry("Fresh Reviewer (clean)", reviewerSummary));
                } catch (error) {
                    if (signal?.aborted) throw taskAbortedError(confirmationAbortStage);
                    return finishDelegation(
                        "review_error",
                        round,
                        confirmationPasses,
                        workerOutput,
                        reviewerSummary,
                        errorText(error),
                    );
                }
            }

            return finishDelegation(
                "reviewed_clean",
                round,
                confirmationPasses,
                workerOutput,
                reviewerSummary,
            );
        }

        return finishDelegation(
            "max_rounds_reached",
            maxRounds,
            confirmationPasses,
            lastWorkerOutput,
            reviewerSummary,
        );
    } finally {
        disposeCurrentReviewer();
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
    throwIfAborted(signal, "before starting Worker");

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
        createReviewer: (options) => host.createReviewer(options),
    };

    try {
        const outcome = await runInnerWorkerReviewerLoop(
            taskSession,
            formatInitialWorkerPrompt(currentTask),
            onStatus,
            signal,
            { onActivity, actionJournalFile: parameters.actionJournalFile },
        );
        return { taskSession, outcome };
    } catch (error) {
        worker.dispose();
        throw error;
    }
}

export interface FollowupTaskOptions {
    reviewerFactory?: ReviewerFactory;
    actionJournalFile: ActionJournalFile;
}

export async function followupTaskSession(
    taskSession: ActiveTaskSession,
    followupInstructions: string,
    signal: AbortSignal | undefined,
    onStatus: ((message: string) => void) | undefined,
    onActivity: ((message: string) => void) | undefined,
    options: FollowupTaskOptions,
): Promise<DelegationOutcome> {
    taskSession.followupCount += 1;
    taskSession.currentTask = followupInstructions;
    return runInnerWorkerReviewerLoop(
        taskSession,
        formatFollowupWorkerPrompt(followupInstructions),
        onStatus,
        signal,
        {
            onActivity,
            reviewerFactory: options.reviewerFactory,
            actionJournalFile: options.actionJournalFile,
        },
    );
}
