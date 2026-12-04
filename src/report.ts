/**
 * Host-neutral Lead-facing report for a completed coo cycle.
 */

import { formatActionJournal } from "./action-journal.ts";
import type { CycleOutcome } from "./orchestrator.ts";

function nextStepFor(outcome: CycleOutcome): string {
    switch (outcome.status) {
        case "verified_clean":
            return "Inspect the affected files and the workspace yourself, then verify the user's request. If fully satisfied, respond to the user. Otherwise call `coo_followup_task` with the exact remaining gap; the Worker is still warm.";
        case "no_changes":
            return "The latest round recorded no write/edit/bash actions. If a change request is listed, treat it as unresolved. Decide whether the task was already satisfied; if not, call `coo_followup_task` with a more explicit instruction.";
        case "max_rounds_reached":
            return "The inner round cap was reached before the latest Verifier change request could be sent back to the Worker. The Verifier change request above is unresolved. Call `coo_followup_task` to continue with it, or report it to the user.";
        case "worker_error":
            return "The Worker failed before completing this delegation. The workspace may contain the actions above. Inspect them, then call `coo_followup_task` to retry, or report the failure to the user.";
        case "verification_error":
            return "The Verifier failed before completing this delegation. The workspace may contain the actions above. Inspect them, then call `coo_followup_task` to retry verification, or report the failure to the user.";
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
    const verifierSummary = outcome.verifierSummary.trim()
        ? `\n## Verifier Summary\n${outcome.verifierSummary}`
        : "";
    const workerOutput =
        (outcome.status === "no_changes" ||
            outcome.status === "worker_error" ||
            outcome.status === "verification_error") &&
        outcome.workerOutput.trim()
            ? `\n## Worker Output\n${outcome.workerOutput}`
            : "";
    const changeRequest = outcome.changeRequest
        ? `\n## Pending Change Request\n${outcome.changeRequest}`
        : "";
    const warnings =
        outcome.warnings.length > 0
            ? `\n## Warnings\n${outcome.warnings.map((warning) => `- ${warning}`).join("\n")}`
            : "";
    const errorTitle = outcome.status === "worker_error" ? "Worker Error" : "Verification Error";
    const error = outcome.error ? `\n## ${errorTitle}\n${outcome.error}` : "";

    return [
        "# coo Delegation Result",
        `Status: ${outcome.status}`,
        `Inner rounds: ${outcome.rounds}`,
        `Clean-slate Verifier passes: ${outcome.freshPasses}`,
        "",
        "## Worker Actions",
        formatActionJournal(outcome.actions),
        workerOutput,
        verifierSummary,
        warnings,
        error,
        changeRequest,
        "",
        "## Required Next Step",
        nextStepFor(outcome),
    ].join("\n");
}
