import { describe, expect, it } from "vitest";
import type { CycleOutcome } from "./orchestrator.ts";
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
        const outcome: CycleOutcome = {
            status: "verified_clean",
            rounds: 1,
            freshPasses: 0,
            actions,
            workerOutput: "worker summary",
            verifierSummary,
            warnings: [],
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).toContain("write `src/a.ts`");
        expect(text).toContain("command-0 ");
        expect(text).toContain("command-99 ");
        expect(text).toContain(verifierSummary);
        expect(text).not.toContain("omitted");
        expect(text).not.toContain("Lead follow-ups used");
        expect(text).not.toContain("## Worker Output");
        expect(text).not.toContain("\n\n\n");
    });

    it("reports verification errors, warnings, and the Worker summary", () => {
        const outcome: CycleOutcome = {
            status: "verification_error",
            rounds: 1,
            freshPasses: 0,
            actions: [{ kind: "write", path: "src/a.ts" }],
            workerOutput: "worker summary",
            verifierSummary: "",
            warnings: ["Verifier context overflow compaction started."],
            error: "Verifier run failed: provider unavailable.",
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).toContain("Status: verification_error");
        expect(text).toContain("## Verification Error");
        expect(text).toContain("Verifier run failed: provider unavailable.");
        expect(text).toContain("## Warnings");
        expect(text).toContain("Verifier context overflow compaction started.");
        expect(text).toContain("## Worker Output");
        expect(text).toContain("worker summary");
        expect(text).toContain("take over verification");
        expect(text).toContain("only re-runs if the Worker performs write/edit/bash actions");
    });

    it("labels Worker failures and includes their actions without a partial summary", () => {
        const outcome: CycleOutcome = {
            status: "worker_error",
            rounds: 1,
            freshPasses: 0,
            actions: [{ kind: "write", path: "src/a.ts" }],
            workerOutput: "partial summary",
            verifierSummary: "",
            warnings: [],
            error: "provider unavailable",
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).toContain("Status: worker_error");
        expect(text).toContain("## Worker Error");
        expect(text).toContain("provider unavailable");
        expect(text).not.toContain("## Worker Output");
    });

    it("reports a pending Verifier change request on no_changes with dispute guidance", () => {
        const outcome: CycleOutcome = {
            status: "no_changes",
            rounds: 2,
            freshPasses: 0,
            actions: [{ kind: "bash", command: "pnpm test", exitCode: 0 }],
            workerOutput: "The requested change is unnecessary.",
            verifierSummary: "",
            changeRequest: "Please add the missing boundary check.",
            warnings: [],
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).toContain("## Pending Change Request");
        expect(text).toContain("Please add the missing boundary check.");
        expect(text).toContain("## Worker Output");
        expect(text).toContain("disputing or rejecting it");
    });

    it("includes the Worker output at the round cap", () => {
        const outcome: CycleOutcome = {
            status: "max_rounds_reached",
            rounds: 20,
            freshPasses: 0,
            actions: [{ kind: "write", path: "src/a.ts" }],
            workerOutput: "last attempted fix",
            verifierSummary: "",
            changeRequest: "still failing",
            warnings: [],
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).toContain("Status: max_rounds_reached");
        expect(text).toContain("## Pending Change Request");
        expect(text).toContain("## Worker Output");
        expect(text).toContain("last attempted fix");
    });

    it("uses direct no_changes guidance when no change request is pending", () => {
        const outcome: CycleOutcome = {
            status: "no_changes",
            rounds: 1,
            freshPasses: 0,
            actions: [],
            workerOutput: "Already implemented.",
            verifierSummary: "",
            warnings: [],
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).not.toContain("## Pending Change Request");
        expect(text).not.toContain("disputing or rejecting it");
        expect(text).toContain("whether the task was already satisfied");
    });
});
