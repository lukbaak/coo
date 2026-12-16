import { describe, expect, it } from "vitest";
import type { DelegationOutcome } from "./orchestrator.ts";
import { formatOutcomeForLead } from "./report.ts";

describe("formatOutcomeForLead", () => {
    it("includes the full action list and Verifier summary", () => {
        const actions = [
            { kind: "write" as const, path: "src/a.ts" },
            ...Array.from({ length: 100 }, (_, index) => ({
                kind: "bash" as const,
                command: `command-${index} ${"x".repeat(450)}`,
                exitCode: 0,
            })),
        ];
        const verifierSummary = `verifier-${"v".repeat(10_000)}`;
        const outcome: DelegationOutcome = {
            status: "verified_clean",
            rounds: 1,
            freshPasses: 0,
            actions,
            workerOutput: "worker summary",
            verifierSummary,
            warnings: [],
        };

        const formattedReport = formatOutcomeForLead(outcome);

        expect(formattedReport).toContain("write `src/a.ts`");
        expect(formattedReport).toContain("command-0 ");
        expect(formattedReport).toContain("command-99 ");
        expect(formattedReport).toContain(verifierSummary);
        expect(formattedReport).toContain("# coo Delegation Result\n\nStatus: verified_clean");
        expect(formattedReport).toContain("## Worker Actions\n\n");
        expect(formattedReport).toContain("## Verifier Summary\n\n");
        expect(formattedReport).not.toContain("omitted");
        expect(formattedReport).not.toContain("Lead follow-ups used");
        expect(formattedReport).not.toContain("Inner rounds");
        expect(formattedReport).not.toContain("Clean-slate Verifier passes");
        expect(formattedReport).not.toContain("## Worker Output");
        expect(formattedReport).toContain("Re-inspect the workspace");
        expect(formattedReport).not.toContain("\n\n\n");
    });

    it("reports verification errors, warnings, and the Worker summary", () => {
        const outcome: DelegationOutcome = {
            status: "verification_error",
            rounds: 1,
            freshPasses: 0,
            actions: [{ kind: "write", path: "src/a.ts" }],
            workerOutput: "worker summary",
            verifierSummary: "",
            warnings: ["Verifier context overflow compaction started."],
            error: "Verifier run failed: provider unavailable.",
        };

        const formattedReport = formatOutcomeForLead(outcome);

        expect(formattedReport).toContain("Status: verification_error");
        expect(formattedReport).toContain("## Verification Error");
        expect(formattedReport).toContain("Verifier run failed: provider unavailable.");
        expect(formattedReport).toContain("## Warnings");
        expect(formattedReport).toContain("Verifier context overflow compaction started.");
        expect(formattedReport).toContain("## Worker Output");
        expect(formattedReport).toContain("worker summary");
        expect(formattedReport).toContain("take over verification");
        expect(formattedReport).toContain("re-runs only if the Worker runs write, edit, or bash tools");
    });

    it("labels Worker failures and includes their actions without a partial summary", () => {
        const outcome: DelegationOutcome = {
            status: "worker_error",
            rounds: 1,
            freshPasses: 0,
            actions: [{ kind: "write", path: "src/a.ts" }],
            workerOutput: "partial summary",
            verifierSummary: "",
            warnings: [],
            error: "provider unavailable",
        };

        const formattedReport = formatOutcomeForLead(outcome);

        expect(formattedReport).toContain("Status: worker_error");
        expect(formattedReport).toContain("## Worker Error");
        expect(formattedReport).toContain("provider unavailable");
        expect(formattedReport).not.toContain("## Worker Output");
    });

    it("includes the Worker output at the round cap", () => {
        const outcome: DelegationOutcome = {
            status: "max_rounds_reached",
            rounds: 20,
            freshPasses: 0,
            actions: [{ kind: "write", path: "src/a.ts" }],
            workerOutput: "last attempted fix",
            verifierSummary: "",
            changeRequest: "still failing",
            warnings: [],
        };

        const formattedReport = formatOutcomeForLead(outcome);

        expect(formattedReport).toContain("Status: max_rounds_reached");
        expect(formattedReport).toContain("## Pending Change Request");
        expect(formattedReport).toContain("## Worker Output");
        expect(formattedReport).toContain("last attempted fix");
    });

    it("formats no_changes guidance when the Worker ran no write, edit, or bash tools", () => {
        const outcome: DelegationOutcome = {
            status: "no_changes",
            rounds: 1,
            freshPasses: 0,
            actions: [],
            workerOutput: "Already implemented.",
            verifierSummary: "",
            warnings: [],
        };

        const formattedReport = formatOutcomeForLead(outcome);

        expect(formattedReport).toContain("## Worker Output");
        expect(formattedReport).toContain("Already implemented.");
        expect(formattedReport).not.toContain("## Pending Change Request");
        expect(formattedReport).toContain("whether the task was already satisfied");
    });
});
