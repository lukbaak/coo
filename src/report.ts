import { formatActionJournal } from "./action-journal.ts";
import type { DelegationOutcome } from "./orchestrator.ts";

function suggestedNextStepFor(outcome: DelegationOutcome): string {
    switch (outcome.status) {
        case "verified_clean":
            return "Re-inspect the workspace and any other changed state to confirm the user's request is satisfied, or call `coo_continue_task` for remaining gaps.";
        case "no_changes":
            return "The Worker ran no write, edit, or bash tools, so verification did not run. Re-inspect the workspace and other relevant state to decide whether the task was already satisfied or needs `coo_continue_task`.";
        case "max_rounds_reached":
            return "The round limit was reached before the Pending Change Request above could be sent to the Worker. Re-inspect the workspace and other relevant state, then continue via `coo_continue_task` or report the unresolved issue to the user.";
        case "worker_error":
            return "The Worker failed mid-run; partial actions above may already have taken effect, and any partial Worker text was omitted. Re-inspect the workspace and other relevant state before retrying with `coo_continue_task` or reporting the failure.";
        case "verification_error":
            return "The Verifier failed. Re-inspect the workspace and other relevant state to take over verification yourself, or call `coo_continue_task` if Worker changes are needed (verification re-runs only if the Worker runs write, edit, or bash tools).";
    }
}

export function toToolDetails(outcome: DelegationOutcome) {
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

export function formatOutcomeForLead(outcome: DelegationOutcome): string {
    const sections = [
        [
            "# coo Delegation Result",
            "",
            `Status: ${outcome.status}`,
        ].join("\n"),
        `## Worker Actions\n\n${formatActionJournal(outcome.actions)}`,
    ];

    if (
        (outcome.status === "no_changes" ||
            outcome.status === "max_rounds_reached" ||
            outcome.status === "verification_error") &&
        outcome.workerOutput.trim()
    ) {
        sections.push(`## Worker Output\n\n${outcome.workerOutput}`);
    }
    if (outcome.verifierSummary.trim()) {
        sections.push(`## Verifier Summary\n\n${outcome.verifierSummary}`);
    }
    if (outcome.warnings.length > 0) {
        sections.push(`## Warnings\n\n${outcome.warnings.map((warning) => `- ${warning}`).join("\n")}`);
    }
    if (outcome.error) {
        const errorTitle = outcome.status === "worker_error" ? "Worker Error" : "Verification Error";
        sections.push(`## ${errorTitle}\n\n${outcome.error}`);
    }
    if (outcome.changeRequest) {
        sections.push(`## Pending Change Request\n\n${outcome.changeRequest}`);
    }
    sections.push(`## Suggested Next Step\n\n${suggestedNextStepFor(outcome)}`);

    return sections.join("\n\n");
}
