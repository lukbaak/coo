import { describe, expect, it } from "vitest";
import type { CycleOutcome } from "./orchestrator.ts";
import { formatOutcomeForLead } from "./report.ts";

describe("formatOutcomeForLead", () => {
    it("includes the full action list and Verifier output", () => {
        const actions = [
            { kind: "write" as const, path: "src/a.ts" },
            ...Array.from({ length: 100 }, (_, index) => ({
                kind: "bash" as const,
                command: `command-${index} ${"x".repeat(450)}`,
                exitCode: 0,
            })),
        ];
        const verifierOutput = `verifier-${"v".repeat(10_000)}`;
        const outcome: CycleOutcome = {
            status: "verified_clean",
            rounds: 1,
            freshPasses: 0,
            actions,
            workerOutput: "",
            verifierOutput,
            blockers: [],
            advisories: [],
        };

        const text = formatOutcomeForLead(outcome);

        expect(text).toContain("write `src/a.ts`");
        expect(text).toContain("command-0 ");
        expect(text).toContain("command-99 ");
        expect(text).toContain(verifierOutput);
        expect(text).not.toContain("omitted");
        expect(text).not.toContain("Lead follow-ups used");
    });
});
