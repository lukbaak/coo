/**
 * coo extension entry point.
 *
 * The Lead (the Pi session that loads this extension) is read-only. It delegates
 * implementation to the Worker and independent review to the Verifier through
 * two tools. The Worker stays warm after a delegation so the Lead can request
 * follow-up fixes before responding; it is disposed when the Lead's run settles
 * (including an aborted run), when the user rewinds, or on shutdown.
 */

import {
    type ExtensionAPI,
    type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { formatActionJournal } from "./action-journal.ts";
import {
    MAX_FOLLOWUPS,
    runInnerWorkerVerifierLoop,
    startNewTaskSession,
    type ActiveTaskSession,
    type CycleOutcome,
} from "./orchestrator.ts";

const LEAD_DENY_TOOLS = new Set(["write", "edit", "submit_verdict"]);

const LEAD_SYSTEM_SECTION = `## coo Three-Agent Delegation (Lead)

You are the Lead. You own the user conversation and a read-only view of the codebase. You never edit source files or change repository state yourself.

- \`coo_start_task\`: start the Worker and the Verifier. It records the Worker's actions and runs the warm Worker/Verifier loop. If the current Verifier session previously requested changes and later reports clean, a clean-slate confirmation pass runs. The Worker stays warm afterwards.
- \`coo_followup_task\`: send specific gaps to the still-warm Worker. It runs the same Worker/Verifier loop again. You may use it at most twice per task.

Workflow:
1. Explore the workspace and run tests or inspections as needed. You are read-only: do not modify source files, repository state, or the Git index. Delegate all source edits and actions that change repository state with \`coo_start_task\`.
2. Give the Worker a complete task specification, including acceptance criteria and any relevant files.
3. When the tool returns, inspect the affected files and the workspace yourself. Do not trust pre-edit file contents in your earlier history.
4. Compare the result with the user's request. If something is missing or wrong, call \`coo_followup_task\` with exact gaps.
5. Only report success when the status is \`verified_clean\` and you have verified the user's request yourself. If a blocker clearly conflicts with the user's explicit request, explain the conflict to the user and let them decide; never silently ignore it or claim success while blockers remain.
6. When your turn ends, the Worker is cleared automatically. \`coo_followup_task\` only works during the current turn; a later follow-up needs a new \`coo_start_task\`. A new task also clears any previous warm Worker.

The Verifier receives the task specification and all follow-up requests as context. They were written for the Worker, and the Verifier uses them only to verify the work. You remain responsible for the final user-facing acceptance: after a clean verdict, verify the user's request yourself.

All three agents can use skills: load a matching SKILL.md when a skill applies. You have bash access, but use it only for read-only inspection and tests; never change files or repository state yourself.`;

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

function toToolDetails(outcome: CycleOutcome) {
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

function formatOutcomeForLead(outcome: CycleOutcome, followupsUsed: number): string {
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

export default function cooExtension(pi: ExtensionAPI): void {
    let activeTask: ActiveTaskSession | null = null;
    let delegationInFlight = false;

    function setStatus(ctx: ExtensionContext, text: string | undefined): void {
        if (ctx.hasUI) ctx.ui.setStatus("coo", text);
    }

    function clearActiveTask(ctx?: ExtensionContext): void {
        const task = activeTask;
        activeTask = null;
        if (task) {
            try {
                task.worker.dispose();
            } catch {
                // The session is already unusable; clearing the reference is enough.
            }
        }
        if (ctx) setStatus(ctx, undefined);
    }

    pi.registerTool({
        name: "coo_start_task",
        label: "Start Task (Worker + Verifier)",
        description:
            "Delegate an implementation task to the Worker and verification to the Verifier. Records the worker's actions and runs warm Worker/Verifier rounds. A clean-slate Verifier pass runs only after the current Verifier session previously requested changes. Keeps the Worker warm for follow-ups.",
        promptSnippet: "Start implementation and verification with the coo agents",
        promptGuidelines: [
            "Use coo_start_task for source edits and actions that change repository state.",
            "Provide a complete task specification with acceptance criteria and any relevant files.",
        ],
        parameters: Type.Object({
            task: Type.String({ description: "Complete task specification for the Worker, including acceptance criteria and any relevant files." }),
        }),
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            if (!params.task.trim()) {
                throw new Error("Task specification must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            delegationInFlight = true;
            try {
                clearActiveTask(ctx);
                const report = (message: string) => {
                    setStatus(ctx, `coo: ${message}`);
                    onUpdate?.({
                        content: [{ type: "text", text: message }],
                        details: { phase: message },
                    });
                };
                const { taskSession, outcome } = await startNewTaskSession(
                    ctx,
                    {
                        task: params.task,
                    },
                    signal,
                    report,
                );
                activeTask = taskSession;
                setStatus(ctx, "coo: awaiting Lead sign-off");
                return {
                    content: [
                        {
                            type: "text",
                            text: formatOutcomeForLead(outcome, 0),
                        },
                    ],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTask(ctx);
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`coo_start_task failed: ${message}`, { cause: error });
            } finally {
                delegationInFlight = false;
            }
        },
    });

    pi.registerTool({
        name: "coo_followup_task",
        label: "Follow Up With the Warm Worker",
        description:
            "Send follow-up instructions to the still-warm Worker and re-run the Verifier loop. At most two follow-ups are allowed per task.",
        promptSnippet: "Ask the warm Worker to address remaining gaps, then re-verify with the Verifier",
        promptGuidelines: [
            "Use coo_followup_task to continue with a concrete remaining gap, including unresolved Verifier blockers after max_rounds_reached.",
        ],
        parameters: Type.Object({
            followupInstructions: Type.String({
                description: "Specific gaps or corrections found during the Lead's codebase refresh.",
            }),
        }),
        async execute(_toolCallId, params, signal, onUpdate, ctx) {
            if (!params.followupInstructions.trim()) {
                throw new Error("Follow-up instructions must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            const task = activeTask;
            if (!task) {
                throw new Error("No warm Worker session. Call coo_start_task first.");
            }
            if (task.followupCount >= MAX_FOLLOWUPS) {
                throw new Error(
                    `Maximum Lead follow-up cap (${MAX_FOLLOWUPS}) reached. Report the current state to the user.`,
                );
            }
            delegationInFlight = true;
            try {
                task.followupCount += 1;
                task.workerBrief = `${task.workerBrief}\n\n## Follow-Up Request (Lead)\n${params.followupInstructions}`;
                const report = (message: string) => {
                    setStatus(ctx, `coo (followup ${task.followupCount}/${MAX_FOLLOWUPS}): ${message}`);
                    onUpdate?.({
                        content: [{ type: "text", text: message }],
                        details: { phase: message },
                    });
                };
                const outcome = await runInnerWorkerVerifierLoop(
                    task,
                    [
                        "The Lead refreshed its view of the workspace and requested follow-up changes.",
                        "",
                        params.followupInstructions,
                        "",
                        "Apply exactly the requested corrections, keep unrelated changes intact, then stop.",
                    ].join("\n"),
                    report,
                    signal,
                );
                setStatus(ctx, "coo: awaiting Lead sign-off");
                return {
                    content: [
                        {
                            type: "text",
                            text: formatOutcomeForLead(outcome, task.followupCount),
                        },
                    ],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveTask(ctx);
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`coo_followup_task failed: ${message}`, { cause: error });
            } finally {
                delegationInFlight = false;
            }
        },
    });

    pi.on("session_start", async (_event, ctx) => {
        clearActiveTask();
        const activeTools = pi.getAllTools()
            .map((tool) => tool.name)
            .filter((name) => !LEAD_DENY_TOOLS.has(name));
        pi.setActiveTools(activeTools);
        setStatus(ctx, "coo: lead");
    });

    pi.on("before_agent_start", async (event) => {
        event.systemPromptOptions.sections.coo_lead = LEAD_SYSTEM_SECTION;
    });

    // agent_settled fires after a normal finish and after an aborted run.
    // Either way, the warm Worker must not leak into the next input. A halt is
    // therefore handled by the same cleanup as a completed turn.
    pi.on("agent_settled", async (_event, ctx) => {
        clearActiveTask();
        setStatus(ctx, "coo: lead");
    });

    // A rewind or branch starts a different path. The next input must be
    // handled by the Lead first, so dispose the warm Worker and its context.
    pi.on("session_tree", async (_event, ctx) => {
        clearActiveTask();
        setStatus(ctx, "coo: lead");
    });

    pi.on("session_shutdown", async () => {
        clearActiveTask();
    });
}
