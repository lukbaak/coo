import { formatActionJournal } from "./action-journal.ts";
import type { DelegationOutcome } from "./orchestrator.ts";

function suggestedNextStepFor(outcome: DelegationOutcome): string | undefined {
    switch (outcome.status) {
        case "reviewed_clean":
            return undefined;
        case "no_changes":
            return "The Worker recorded no write, edit, or bash actions, so the Reviewer did not run. Re-inspect the workspace to determine whether the task was already satisfied or the brief needs clarification.";
        case "max_rounds_reached":
            return "The round limit was reached before the pending change request above could be sent to the Worker. Continue with `coo_delegate` or report the unresolved issue to the user.";
        case "worker_error":
            return "Actions recorded before the failure may already have taken effect, and no Worker summary is available. Retry with `coo_delegate` or report the failure.";
        case "review_error":
            return "Take over the review yourself after inspecting the workspace, or call `coo_delegate` if Worker changes are needed; the Reviewer runs again only when the Worker records a write, edit, or bash action.";
    }
}

export function toToolDetails(outcome: DelegationOutcome) {
    return {
        status: outcome.status,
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
    const suggestedNextStep = suggestedNextStepFor(outcome);
    if (suggestedNextStep) {
        sections.push(`## Suggested Next Step\n\n${suggestedNextStep}`);
    }

    return sections.join("\n\n");
}
