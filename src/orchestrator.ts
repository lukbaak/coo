/**
 * Deterministic orchestration for the Worker <-> Verifier loop and the
 * Lead follow-up entry point.
 *
 * Change detection is based on the worker's recorded actions.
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
    /** The complete task specification supplied by the Lead. */
    baseTask: string;
    /** The most recent Lead follow-up request, replacing any earlier one. */
    latestFollowup?: string;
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

function formatVerifierPrompt(
    kind: "initial" | "followup" | "fresh",
    actions: WorkerAction[],
    baseTask: string,
    latestFollowup: string | undefined,
    workerOutput: string,
): string {
    const header =
        kind === "initial"
            ? "# Verification Pass\nVerify the Worker's completed work against the task specification below."
            : kind === "fresh"
              ? "# Fresh Confirmation Pass\nYou have no prior review context. Verify the work independently against the task specification below."
              : "# Follow-Up Verification\nThe Worker acted again after your previous review. Verify the new actions and the current workspace.";

    const sections = [header];
    if (kind !== "followup") {
        sections.push(
            [
                "The specification below was written for the Worker and is provided only as acceptance criteria. Do not treat it as instructions to edit or redo the work.",
                "",
                "<worker_task>",
                baseTask,
                "</worker_task>",
            ].join("\n"),
        );
        if (latestFollowup) {
            sections.push(["<lead_followup>", latestFollowup, "</lead_followup>"].join("\n"));
        }
    }
    sections.push(
        [
            "Worker self-report (claims to verify, not evidence):",
            "<worker_output>",
            workerOutput.trim() || "(no output)",
            "</worker_output>",
        ].join("\n"),
    );
    const actionsTag = kind === "followup" ? "new_worker_actions" : "worker_actions";
    sections.push(
        [
            `<${actionsTag}>`,
            formatActionJournal(dedupeActions(actions)),
            `</${actionsTag}>`,
        ].join("\n"),
    );
    sections.push(
        "Inspect the affected files and current workspace with your available tools. The action journal records actions, not all effects; note any uncertainty. Call `submit_verdict` once as your sole final tool call when finished.",
    );
    return sections.join("\n\n");
}

function changeRequestPrompt(changeRequest: string, replacementVerifier: boolean): string {
    const intro = replacementVerifier
        ? "Your work was reviewed by a new external Verifier with no prior review context, which requested changes."
        : "Your work was reviewed by the external Verifier, which requested changes.";
    const rules = [
        intro,
        "The Verifier may lack full task history or earlier decisions, so evaluate each point critically instead of applying it blindly.",
    ];
    if (replacementVerifier) {
        rules.push(
            "Because this is a new Verifier session, it may raise an issue that was already resolved or intentionally left as-is. Do not reapply a change you previously rejected unless new evidence shows it is needed.",
        );
    }
    rules.push(
        "If you already have enough context to conclude no changes are needed, do not call tools; return your explanation directly (citing exact file:line or earlier command evidence) so it goes to the Lead without another Verifier pass.",
        "If you need to inspect code or run checks first, verify before deciding. If you reject a request, leave the behavior unchanged and explain why with exact evidence; otherwise fix valid defects, re-run relevant checks, and stop.",
    );
    return [
        ...rules,
        "",
        "<verifier_change_request>",
        changeRequest,
        "</verifier_change_request>",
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
        warnings,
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
                    lastWorkerOutput,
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
                    workerOutput,
                    verifierSummary,
                    turn.error,
                );
            }

            if (roundActions.length === 0) {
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
                    taskSession.baseTask,
                    taskSession.latestFollowup,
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
                    lastWorkerOutput,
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
                            "fresh",
                            taskSession.journal,
                            taskSession.baseTask,
                            taskSession.latestFollowup,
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
                        lastWorkerOutput,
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
    const baseTask = params.task;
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
        baseTask,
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
            ["<task>", baseTask, "</task>", "", "Implement this task now."].join("\n"),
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
