import { formatActionJournal } from "./action-journal.ts";
import type { DelegationOutcome } from "./orchestrator.ts";

function statusNoteFor(outcome: DelegationOutcome): string | undefined {
    switch (outcome.status) {
        case "reviewed_clean":
            return undefined;
        case "no_changes":
            return "The Worker recorded no write, edit, or bash actions, so the Reviewer did not run.";
        case "max_rounds_reached":
            return "The round limit was reached before the pending change request was sent to the Worker.";
        case "worker_error":
            return "Actions recorded before the failure may already have taken effect, and no Worker summary is available.";
        case "review_error":
            return "The Reviewer pass failed before a verdict, so the result is not fully reviewed.";
    }
}

export function toToolDetails(outcome: DelegationOutcome) {
    return {
        status: outcome.status,
        workerMemory: outcome.workerMemory,
        workerReviewerRounds: outcome.workerReviewerRounds,
        confirmationPasses: outcome.confirmationPasses,
        actions: outcome.actions,
        workerOutput: outcome.workerOutput,
        reviewerSummary: outcome.reviewerSummary,
        changeRequest: outcome.changeRequest,
        warnings: outcome.warnings,
        error: outcome.error,
    };
}

export function formatOutcomeForLead(outcome: DelegationOutcome): string {
    const sections = [
        [
            "",
            "# coo Delegation Result",
            "",
            `Status: ${outcome.status}`,
            `Worker memory: ${outcome.workerMemory}`,
            `Worker-Reviewer rounds: ${outcome.workerReviewerRounds}`,
            `Confirmation passes: ${outcome.confirmationPasses}`,
        ].join("\n"),
        `## Worker Actions\n\n${formatActionJournal(outcome.actions)}`,
    ];

    if (
        (outcome.status === "no_changes" ||
            outcome.status === "max_rounds_reached" ||
            outcome.status === "review_error") &&
        outcome.workerOutput.trim()
    ) {
        sections.push(`## Worker Output\n\n${outcome.workerOutput}`);
    }
    if (outcome.reviewerSummary.trim()) {
        sections.push(`## Reviewer Summary\n\n${outcome.reviewerSummary}`);
    }
    if (outcome.warnings.length > 0) {
        sections.push(`## Warnings\n\n${outcome.warnings.map((warning) => `- ${warning}`).join("\n")}`);
    }
    if (outcome.error) {
        const errorTitle = outcome.status === "worker_error" ? "Worker Error" : "Review Error";
        sections.push(`## ${errorTitle}\n\n${outcome.error}`);
    }
    if (outcome.changeRequest) {
        sections.push(`## Pending Change Request\n\n${outcome.changeRequest}`);
    }
    const statusNote = statusNoteFor(outcome);
    if (statusNote) {
        sections.push(`## Status Note\n\n${statusNote}`);
    }

    return sections.join("\n\n");
}
