/**
 * Host-neutral Lead-facing report for a completed coo cycle.
 */

import { formatActionJournal } from "./action-journal.ts";
import type { CycleOutcome } from "./orchestrator.ts";

function nextStepFor(outcome: CycleOutcome): string {
    switch (outcome.status) {
        case "verified_clean":
            return "Inspect the workspace and any other state the Worker could have changed, then verify the user's request. If fully satisfied, summarize the changes and verification for the user. Otherwise call `coo_followup_task` with the exact remaining gap; the Worker remains available with its context.";
        case "no_changes":
            if (outcome.changeRequest) {
                return "The Worker recorded no write/edit/bash actions after receiving the Pending Change Request above (it may be disputing or rejecting it). Read both the Worker Output and Pending Change Request, inspect the workspace and other state yourself, and either call `coo_followup_task` with explicit instructions, escalate a requirement conflict to the user, or explain if the request is already satisfied.";
            }
            return "The Worker recorded no write/edit/bash actions. Read the Worker Output and inspect the workspace and other state to decide whether the task was already satisfied; if changes are still needed, call `coo_followup_task` with clearer instructions.";
        case "max_rounds_reached":
            return "The inner round cap was reached before the Pending Change Request above could be sent back to the Worker. Review it and inspect the workspace and other state, then call `coo_followup_task` to continue or report the unresolved issue to the user.";
        case "worker_error":
            return "The Worker failed before completing this delegation. Partial actions above may be present in the workspace or other state. Inspect the workspace and other state, then call `coo_followup_task` to retry or report the failure to the user.";
        case "verification_error":
            return "The Verifier failed before completing verification. Inspect the Worker's actions, workspace, and other state yourself to take over verification (re-read changed files and run relevant checks). If edits or additional Worker work are needed, call `coo_followup_task` (note: verification only re-runs if the Worker performs write/edit/bash actions); otherwise verify the work yourself or report the failure to the user.";
    }
}

export function toToolDetails(outcome: CycleOutcome) {
    return {
        status: outcome.status,
        rounds: outcome.rounds,
        freshPasses: outcome.freshPasses,
        actions: outcome.actions,
        workerOutput: outcome.workerOutput,
        verifierSummary: outcome.verifierSummary,
        changeRequest: outcome.changeRequest,
        warnings: outcome.warnings,
        error: outcome.error,
    };
}

/** Render the Markdown returned to the Lead by coo_start_task or coo_followup_task. */
export function formatOutcomeForLead(outcome: CycleOutcome): string {
    const sections = [
        [
            "# coo Delegation Result",
            `Status: ${outcome.status}`,
            `Inner rounds: ${outcome.rounds}`,
            `Clean-slate Verifier passes: ${outcome.freshPasses}`,
        ].join("\n"),
        `## Worker Actions\n${formatActionJournal(outcome.actions)}`,
    ];

    if (
        (outcome.status === "no_changes" ||
            outcome.status === "max_rounds_reached" ||
            outcome.status === "verification_error") &&
        outcome.workerOutput.trim()
    ) {
        sections.push(`## Worker Output\n${outcome.workerOutput}`);
    }
    if (outcome.verifierSummary.trim()) {
        sections.push(`## Verifier Summary\n${outcome.verifierSummary}`);
    }
    if (outcome.warnings.length > 0) {
        sections.push(`## Warnings\n${outcome.warnings.map((warning) => `- ${warning}`).join("\n")}`);
    }
    if (outcome.error) {
        const errorTitle = outcome.status === "worker_error" ? "Worker Error" : "Verification Error";
        sections.push(`## ${errorTitle}\n${outcome.error}`);
    }
    if (outcome.changeRequest) {
        sections.push(`## Pending Change Request\n${outcome.changeRequest}`);
    }
    sections.push(`## Suggested Next Step\n${nextStepFor(outcome)}`);

    return sections.join("\n\n");
}
