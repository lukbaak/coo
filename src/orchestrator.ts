/**
 * Deterministic orchestration for the Worker <-> Verifier loop and the
 * Lead task/follow-up entry points.
 *
 * Initial no-change detection is based on the Worker's recorded actions.
 */

import {
    dedupeActions,
    formatActionJournal,
    type WorkerAction,
} from "./action-journal.ts";
import type {
    AgentHost,
    HostAgentOptions,
    VerifierAgent,
    VerifierReport,
    WorkerAgent,
    WorkerTurnResult,
} from "./agent-host.ts";

const DEFAULT_MAX_ROUNDS = 20;

export type CycleStatus = "verified_clean" | "no_changes" | "max_rounds_reached" | "worker_error" | "verification_error";

export interface ActiveTaskSession {
    /** The active self-contained brief supplied by the Lead for the current delegation. */
    currentTask: string;
    /** Write/edit/bash actions from the current delegation; reset per inner loop. */
    journal: WorkerAction[];
    worker: WorkerAgent;
    /** Follow-up calls in this warm task, for status display only. */
    followupCount: number;
    /** Whether any Verifier pass has already completed for this warm task. */
    hasReviewed?: boolean;
    /** Verification warnings from the current delegation. */
    warnings: string[];
    /** Active status sink for the current delegation; bound by runInnerWorkerVerifierLoop. */
    onStatus?: (message: string) => void;
    /** Active activity sink for the current delegation; bound by runInnerWorkerVerifierLoop. */
    onActivity?: (message: string) => void;
    /** Host verifier factory, captured for this task. */
    createVerifier: VerifierFactory;
}

/** Result of one coo delegation loop, consumed by the Lead report and tool details. */
export interface CycleOutcome {
    status: CycleStatus;
    rounds: number;
    freshPasses: number;
    /** Deduplicated actions from this loop, shown to the Lead. */
    actions: WorkerAction[];
    /** Latest Worker output. */
    workerOutput: string;
    /** Latest Verifier summary. */
    verifierSummary: string;
    /** Latest Verifier change request, if the Worker has not resolved it. */
    changeRequest?: string;
    /** Verification warnings from this loop. */
    warnings: string[];
    /** Set when status is worker_error or verification_error. */
    error?: string;
}

export interface StartTaskParams {
    task: string;
}

export type VerifierFactory = (options?: HostAgentOptions) => Promise<VerifierAgent>;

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
    kind: "initial" | "followup",
    actions: WorkerAction[],
    workerTask: string,
    workerOutput: string,
): string {
    const header =
        kind === "followup"
            ? "# Follow-Up Verification\nThe Worker responded to your previous review."
            : "# Verification Pass";

    const sections = [header];
    if (kind !== "followup") {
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
        kind === "followup"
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

function changeRequestPrompt(changeRequest: string, replacementVerifier: boolean): string {
    const intro = replacementVerifier
        ? "A fresh Verifier (with no prior review history) requested changes:"
        : "The Verifier requested changes:";
    const guidance = replacementVerifier
        ? "Fix valid issues. Do not undo intentional decisions you already justified unless new evidence warrants it; if an item is invalid or conflicts with the task, leave it unchanged and explain why with concrete evidence."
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

function makeOutcome(
    status: CycleStatus,
    rounds: number,
    freshPasses: number,
    actions: WorkerAction[],
    workerOutput: string,
    verifierSummary: string,
    changeRequest: string | undefined,
    warnings: string[],
    error?: string,
): CycleOutcome {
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
): Promise<CycleOutcome> {
    const maxRounds = Math.max(1, options.maxRounds ?? DEFAULT_MAX_ROUNDS);
    const makeVerifier = options.verifierFactory ?? taskSession.createVerifier;
    taskSession.journal.length = 0;
    taskSession.warnings.length = 0;
    let lastChangeRequest: string | undefined;
    const finish = (
        status: CycleStatus,
        rounds: number,
        freshPasses: number,
        workerOutput: string,
        verifierSummary: string,
        error?: string,
    ): CycleOutcome =>
        makeOutcome(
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
    let verifierRequestedChanges = false;
    let lastWorkerOutput = "";
    let verifierSummary = "";
    const verifierState: { current: VerifierAgent | null } = { current: null };
    let verifierHasContext = false;
    const prevOnStatus = taskSession.onStatus;
    const prevOnActivity = taskSession.onActivity;
    taskSession.onStatus = onStatus;
    taskSession.onActivity = options.onActivity;
    const emitPhase = (message: string) => {
        onStatus?.(message);
        options.onActivity?.(message);
    };

    const getVerifier = async (): Promise<VerifierAgent> => {
        if (verifierState.current) return verifierState.current;
        const created = await makeVerifier({
            onToolStart: (toolName) => onStatus?.(`Verifier: ${toolName}`),
            onActivity: options.onActivity,
            onWarning: (message) => taskSession.warnings.push(message),
        });
        verifierState.current = created;
        verifierHasContext = false;
        verifierRequestedChanges = false;
        return created;
    };

    const resetVerifier = async (): Promise<VerifierAgent> => {
        verifierState.current?.dispose();
        verifierState.current = null;
        verifierHasContext = false;
        verifierRequestedChanges = false;
        return getVerifier();
    };

    try {
        for (let round = 1; round <= maxRounds; round += 1) {
            throwIfAborted(signal);

            emitPhase(`Round ${round}/${maxRounds}: Worker implementing...`);
            let turn: WorkerTurnResult;
            try {
                turn = await taskSession.worker.prompt(nextWorkerPrompt, signal);
                throwIfAborted(signal);
            } catch (error) {
                if (signal?.aborted) throw error;
                return finish(
                    "worker_error",
                    round,
                    freshPasses,
                    "",
                    verifierSummary,
                    errorText(error),
                );
            }
            const workerOutput = turn.text;
            lastWorkerOutput = workerOutput;

            const roundActions = turn.actions;
            taskSession.journal.push(...roundActions);
            if (turn.error) {
                return finish(
                    "worker_error",
                    round,
                    freshPasses,
                    "",
                    verifierSummary,
                    turn.error,
                );
            }

            if (!lastChangeRequest && roundActions.length === 0) {
                return finish(
                    "no_changes",
                    round,
                    freshPasses,
                    workerOutput,
                    verifierSummary,
                );
            }

            const replacementVerifier = !verifierHasContext && Boolean(taskSession.hasReviewed);
            try {
                const activeVerifier = await getVerifier();
                const warmPrompt = formatVerifierPrompt(
                    verifierHasContext ? "followup" : "initial",
                    verifierHasContext ? roundActions : taskSession.journal,
                    taskSession.currentTask,
                    workerOutput,
                );
                emitPhase(`Round ${round}/${maxRounds}: Verifier reviewing...`);
                const report = await activeVerifier.verify(warmPrompt, signal);
                verifierHasContext = true;
                throwIfAborted(signal);

                verifierSummary = report.summary?.trim() ?? "";
                const changeRequest = changeRequestFromReport(report, "Verifier");
                taskSession.hasReviewed = true;
                if (changeRequest) {
                    options.onActivity?.(formatActivityEntry("Verifier (changes requested)", changeRequest));
                    lastChangeRequest = changeRequest;
                    verifierRequestedChanges = true;
                    nextWorkerPrompt = changeRequestPrompt(changeRequest, replacementVerifier);
                    continue;
                }
                options.onActivity?.(formatActivityEntry("Verifier (clean)", verifierSummary));
                lastChangeRequest = undefined;
            } catch (error) {
                if (signal?.aborted) throw error;
                return finish(
                    "verification_error",
                    round,
                    freshPasses,
                    workerOutput,
                    verifierSummary,
                    errorText(error),
                );
            }

            // A clean verdict from a verifier session that has never requested
            // changes ends the loop. Once this session has requested changes,
            // a clean verdict triggers a fresh session; that new session can
            // request changes and trigger another fresh pass in turn.
            if (verifierRequestedChanges) {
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
                    verifierHasContext = true;
                    throwIfAborted(signal);

                    verifierSummary = freshReport.summary?.trim() ?? "";
                    const freshChangeRequest = changeRequestFromReport(freshReport, "Fresh Verifier");
                    taskSession.hasReviewed = true;
                    if (freshChangeRequest) {
                        options.onActivity?.(
                            formatActivityEntry("Fresh Verifier (changes requested)", freshChangeRequest),
                        );
                        verifierRequestedChanges = true;
                        lastChangeRequest = freshChangeRequest;
                        nextWorkerPrompt = changeRequestPrompt(freshChangeRequest, true);
                        continue;
                    }
                    options.onActivity?.(formatActivityEntry("Fresh Verifier (clean)", verifierSummary));
                    lastChangeRequest = undefined;
                } catch (error) {
                    if (signal?.aborted) throw error;
                    return finish(
                        "verification_error",
                        round,
                        freshPasses,
                        workerOutput,
                        verifierSummary,
                        errorText(error),
                    );
                }
            }

            return finish(
                "verified_clean",
                round,
                freshPasses,
                workerOutput,
                verifierSummary,
            );
        }

        return finish(
            "max_rounds_reached",
            maxRounds,
            freshPasses,
            lastWorkerOutput,
            verifierSummary,
        );
    } finally {
        verifierState.current?.dispose();
        taskSession.onStatus = prevOnStatus;
        taskSession.onActivity = prevOnActivity;
    }
}

export async function startNewTaskSession(
    host: AgentHost,
    params: StartTaskParams,
    signal?: AbortSignal,
    onStatus?: (message: string) => void,
    onActivity?: (message: string) => void,
): Promise<{ taskSession: ActiveTaskSession; outcome: CycleOutcome }> {
    const currentTask = params.task;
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
): Promise<CycleOutcome> {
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
