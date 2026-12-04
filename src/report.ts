/**
 * Host-neutral Lead-facing report for a completed coo cycle.
 */

import { formatActionJournal } from "./action-journal.ts";
import { MAX_FOLLOWUPS, type CycleOutcome } from "./orchestrator.ts";

function clip(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}\n...[truncated]...`;
}

function formatIssues(title: string, issues: CycleOutcome["blockers"]): string {
    if (issues.length === 0) return "";
    const body = issues
        .map(
            (issue) =>
                `- [${issue.severity}] \`${issue.file}\`: ${issue.issue}\n  Suggested fix: ${issue.suggestedFix}`,
        )
        .join("\n");
    return `\n## ${title}\n${clip(body, 4_000)}`;
}

function nextStepFor(outcome: CycleOutcome): string {
    switch (outcome.status) {
        case "verified_clean":
            return "Inspect the affected files and the workspace yourself, then verify the user's request. If fully satisfied, respond to the user. Otherwise call `coo_followup_task` with the exact remaining gap; the Worker is still warm.";
        case "no_changes":
            return "The latest round recorded no write/edit/bash actions. If blockers are listed, treat them as unresolved. Decide whether the task was already satisfied; if not, call `coo_followup_task` with a more explicit instruction.";
        case "max_rounds_reached":
            return "The inner round cap was reached before the latest Verifier blockers could be sent back to the Worker. The Verifier output and blockers above are unresolved. If follow-up budget remains, call `coo_followup_task` to continue with them; otherwise report the unresolved issues to the user.";
    }
}

export function toToolDetails(outcome: CycleOutcome) {
    return {
        status: outcome.status,
        rounds: outcome.rounds,
        freshPasses: outcome.freshPasses,
        actions: outcome.actions,
        workerOutput: outcome.workerOutput,
        verifierOutput: outcome.verifierOutput,
        blockers: outcome.blockers,
        advisories: outcome.advisories,
    };
}

export function formatOutcomeForLead(outcome: CycleOutcome, followupsUsed: number): string {
    const blockers = formatIssues("Unresolved Blockers", outcome.blockers);
    const advisories = formatIssues("Non-Blocking Advisories", outcome.advisories);
    const findings =
        blockers || advisories
            ? `${blockers}${advisories}`
            : outcome.verifierOutput.trim()
              ? "\n## Verifier Findings\nNo blockers or advisories."
              : "";
    const verifierOutput = outcome.verifierOutput.trim()
        ? `\n## Verifier Output\n${clip(outcome.verifierOutput, 4_000)}`
        : "";
    const workerOutput =
        outcome.status === "no_changes" && outcome.workerOutput.trim()
            ? `\n## Worker Output\n${clip(outcome.workerOutput, 6_000)}`
            : "";

    return [
        "# coo Delegation Result",
        `Status: ${outcome.status}`,
        `Inner rounds: ${outcome.rounds}`,
        `Clean-slate Verifier passes: ${outcome.freshPasses}`,
        `Lead follow-ups used: ${followupsUsed}/${MAX_FOLLOWUPS}`,
        "",
        "## Worker Actions",
        formatActionJournal(outcome.actions, Number.POSITIVE_INFINITY),
        workerOutput,
        verifierOutput,
        findings,
        "",
        "## Required Next Step",
        nextStepFor(outcome),
    ].join("\n");
}
