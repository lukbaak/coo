import { describe, expect, it } from "vitest";
import type { WorkerAction } from "./action-journal.ts";
import {
    followupTaskSession,
    formatFollowupWorkerPrompt,
    runInnerWorkerVerifierLoop,
    startNewTaskSession,
    type ActiveTaskSession,
    type VerifierFactory,
} from "./orchestrator.ts";
import type {
    AgentHost,
    VerifierAgent,
    VerifierReport,
    WorkerAgent,
    WorkerTurnResult,
} from "./agent-host.ts";

const cleanReport: VerifierReport = { summary: "looks good" };

function changeRequestReport(): VerifierReport {
    return { changeRequest: "broken behavior" };
}

class FakeWorker implements WorkerAgent {
    calls = 0;
    prompts: string[] = [];
    disposed = false;

    constructor(private readonly actionsForRound: (round: number) => WorkerAction[]) {}

    async prompt(text: string): Promise<WorkerTurnResult> {
        this.calls += 1;
        this.prompts.push(text);
        return { text: `worker summary ${this.calls}`, actions: this.actionsForRound(this.calls) };
    }

    dispose(): void {
        this.disposed = true;
    }
}

class FakeVerifier implements VerifierAgent {
    calls = 0;
    prompts: string[] = [];
    disposed = false;

    constructor(private readonly reports: Array<VerifierReport | Error>) {}

    async verify(promptText: string): Promise<VerifierReport> {
        this.prompts.push(promptText);
        const report = this.reports[Math.min(this.calls, this.reports.length - 1)];
        this.calls += 1;
        if (!report) throw new Error("FakeVerifier requires at least one report.");
        if (report instanceof Error) throw report;
        return report;
    }

    dispose(): void {
        this.disposed = true;
    }
}

function verifierFactory(queue: FakeVerifier[]): VerifierFactory {
    return async () => {
        const verifier = queue.shift();
        if (!verifier) throw new Error("No fake verifier left.");
        return verifier;
    };
}

function makeTaskSession(worker: WorkerAgent): ActiveTaskSession {
    return {
        currentTask: "Test task specification.",
        journal: [],
        worker,
        followupCount: 0,
        warnings: [],
        createVerifier: async () => {
            throw new Error("This test must provide a verifier factory.");
        },
    };
}

const writeA: WorkerAction = { kind: "write", path: "src/a.ts" };
const writeB: WorkerAction = { kind: "write", path: "src/b.ts" };

describe("runInnerWorkerVerifierLoop", () => {
    it("returns verified_clean after a first clean verifier pass without a clean-slate pass", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const warm = new FakeVerifier([cleanReport]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(outcome.rounds).toBe(1);
        expect(outcome.freshPasses).toBe(0);
        expect(outcome.actions).toEqual([writeA]);
        expect(outcome.verifierSummary).toBe("looks good");
        expect(warm.prompts[0]).toContain("<worker_task>");
        expect(warm.prompts[0]).toContain("Test task specification.");
        expect(warm.prompts[0]).not.toContain("<lead_followup>");
        expect(warm.prompts[0]).toContain("<worker_output>");
        expect(warm.prompts[0]).toContain("worker summary 1");
        expect(warm.prompts[0]).toContain("Recorded Worker actions:\n<worker_actions>");
        expect(worker.calls).toBe(1);
        expect(warm.calls).toBe(1);
        expect(warm.disposed).toBe(true);
        expect(warm.prompts[0]).toContain("src/a.ts");
        expect(warm.prompts[0]).not.toContain("Delegation Contract");
    });

    it("passes the full Worker output to the Verifier", async () => {
        const longOutput = `worker-${"x".repeat(7_000)}`;
        const worker: WorkerAgent = {
            async prompt() {
                return { text: longOutput, actions: [writeA] };
            },
            dispose() {},
        };
        const warm = new FakeVerifier([cleanReport]);

        await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(warm.prompts[0]).toContain(longOutput);
    });

    it("passes only the active follow-up brief as <worker_task> to the Verifier", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const warm = new FakeVerifier([cleanReport]);
        const taskSession = makeTaskSession(worker);
        taskSession.currentTask = "Apply the latest fix.";

        await runInnerWorkerVerifierLoop(
            taskSession,
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(warm.prompts[0]).toContain("<worker_task>");
        expect(warm.prompts[0]).toContain("Apply the latest fix.");
        expect(warm.prompts[0]).not.toContain("Test task specification.");
        expect(warm.prompts[0]).not.toContain("<lead_followup>");
    });

    it("forwards phases, Verifier activity, and Verifier verdicts to onActivity", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const warm = new FakeVerifier([changeRequestReport(), cleanReport]);
        const fresh = new FakeVerifier([cleanReport]);
        const activities: string[] = [];

        const verifiers = [warm, fresh];
        await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            {
                verifierFactory: async (options) => {
                    options?.onActivity?.("Verifier: reviewing files");
                    const next = verifiers.shift();
                    if (!next) throw new Error("No fake verifier left.");
                    return next;
                },
                onActivity: (message) => activities.push(message),
            },
        );

        expect(activities).toContain("Round 1/20: Worker implementing...");
        expect(activities).toContain("Round 1/20: Verifier reviewing...");
        expect(activities).toContain("Verifier: reviewing files");
        expect(activities).toContain("Verifier (changes requested): broken behavior");
        expect(activities).toContain("Verifier (clean): looks good");
        expect(activities).toContain(
            "Round 2/20: Verifier reported clean. Running clean-slate confirmation pass...",
        );
        expect(activities).toContain("Fresh Verifier (clean): looks good");
    });

    it("returns the Worker actions when the Verifier reports a protocol error", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const warm = new FakeVerifier([
            {
                summary: "The Verifier finished without a verdict.",
                protocolError: "Missing submit_verdict.",
            },
        ]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("verification_error");
        expect(outcome.actions).toEqual([writeA]);
        expect(outcome.error).toContain("Verifier protocol failure: Missing submit_verdict.");
        expect(worker.calls).toBe(1);
        expect(warm.disposed).toBe(true);
    });

    it("returns verification_error when the Verifier throws", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const warm = new FakeVerifier([new Error("provider unavailable")]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("verification_error");
        expect(outcome.actions).toEqual([writeA]);
        expect(outcome.error).toBe("provider unavailable");
        expect(warm.disposed).toBe(true);
    });

    it("rejects a report with both summary and changeRequest", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const verifier = new FakeVerifier([
            { summary: "ready", changeRequest: "also fix this" },
        ]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([verifier]) },
        );

        expect(outcome.status).toBe("verification_error");
        expect(outcome.error).toContain("returned both a summary and a changeRequest");
    });

    it("returns worker_error with the actions recorded before a Worker failure", async () => {
        const worker: WorkerAgent = {
            async prompt() {
                return { text: "partial summary", actions: [writeA], error: "provider unavailable" };
            },
            dispose() {},
        };

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([]) },
        );

        expect(outcome.status).toBe("worker_error");
        expect(outcome.actions).toEqual([writeA]);
        expect(outcome.workerOutput).toBe("");
        expect(outcome.error).toBe("provider unavailable");
    });

    it("returns only actions from the current loop", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const warm = new FakeVerifier([cleanReport]);
        const taskSession = makeTaskSession(worker);
        taskSession.journal.push(writeB);

        const outcome = await runInnerWorkerVerifierLoop(
            taskSession,
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(outcome.actions).toEqual([writeA]);
        expect(warm.prompts[0]).toContain("src/a.ts");
        expect(warm.prompts[0]).not.toContain("src/b.ts");
    });

    it("feeds a change request back to the worker and sends only new actions on re-verification", async () => {
        const worker = new FakeWorker((round) => [round === 1 ? writeA : writeB]);
        const warm = new FakeVerifier([changeRequestReport(), cleanReport]);
        const fresh = new FakeVerifier([cleanReport]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm, fresh]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(outcome.rounds).toBe(2);
        expect(outcome.freshPasses).toBe(1);
        expect(outcome.actions).toEqual([writeA, writeB]);
        expect(outcome.verifierSummary).toBe("looks good");
        expect(worker.calls).toBe(2);
        expect(warm.calls).toBe(2);
        expect(fresh.calls).toBe(1);
        expect(fresh.disposed).toBe(true);
        expect(worker.prompts[1]).toContain("The Verifier requested changes:");
        expect(worker.prompts[1]).not.toContain("fresh Verifier");
        expect(worker.prompts[1]).toContain("If an item is invalid or conflicts with the task");
        expect(worker.prompts[1]).not.toContain("write, edit, or bash");
        expect(worker.prompts[1]).toContain("<verifier_change_request>");
        expect(worker.prompts[1]).toContain("broken behavior");
        expect(warm.prompts[0]).toContain("src/a.ts");
        expect(warm.prompts[1]).toContain("Recorded Worker actions in this round:\n<worker_actions>");
        expect(warm.prompts[1]).not.toContain("<new_worker_actions>");
        expect(warm.prompts[1]).toContain("src/b.ts");
        expect(warm.prompts[1]).not.toContain("src/a.ts");
    });

    it("labels a follow-up loop verifier as new once a prior review has already occurred", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const firstLoopVerifier = new FakeVerifier([cleanReport]);
        const secondLoopVerifier = new FakeVerifier([changeRequestReport(), cleanReport]);
        const freshConfirmation = new FakeVerifier([cleanReport]);
        const taskSession = makeTaskSession(worker);

        await runInnerWorkerVerifierLoop(taskSession, "implement it", undefined, undefined, {
            verifierFactory: verifierFactory([firstLoopVerifier]),
        });
        taskSession.currentTask = "Tighten validation.";

        const outcome = await runInnerWorkerVerifierLoop(
            taskSession,
            "apply follow-up",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([secondLoopVerifier, freshConfirmation]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(worker.prompts[2]).toContain("A fresh Verifier (with no prior review history) requested changes:");
    });

    it("does not label a follow-up verifier as new after an invalid prior report", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const invalid = new FakeVerifier([{ summary: "ready", changeRequest: "also fix this" }]);
        const followupVerifier = new FakeVerifier([changeRequestReport(), cleanReport]);
        const fresh = new FakeVerifier([cleanReport]);
        const taskSession = makeTaskSession(worker);

        const first = await runInnerWorkerVerifierLoop(taskSession, "implement it", undefined, undefined, {
            verifierFactory: verifierFactory([invalid]),
        });
        expect(first.status).toBe("verification_error");

        taskSession.currentTask = "Tighten validation.";
        const outcome = await runInnerWorkerVerifierLoop(
            taskSession,
            "apply follow-up",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([followupVerifier, fresh]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(worker.prompts[2]).not.toContain("fresh Verifier");
    });

    it("runs another fresh pass when the fresh session itself requested changes", async () => {
        const worker = new FakeWorker((round) => [
            { kind: "write", path: `src/a-${round}.ts` },
        ]);
        const warm = new FakeVerifier([changeRequestReport(), cleanReport]);
        const freshOne = new FakeVerifier([changeRequestReport(), cleanReport]);
        const freshTwo = new FakeVerifier([cleanReport]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm, freshOne, freshTwo]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(outcome.rounds).toBe(3);
        expect(outcome.freshPasses).toBe(2);
        expect(outcome.actions).toHaveLength(3);
        expect(worker.calls).toBe(3);
        expect(warm.calls).toBe(2);
        expect(freshOne.calls).toBe(2);
        expect(freshTwo.calls).toBe(1);
        expect(warm.disposed).toBe(true);
        expect(freshOne.disposed).toBe(true);
        expect(freshTwo.disposed).toBe(true);
        expect(freshOne.prompts[0]).toContain("# Verification Pass");
        expect(freshOne.prompts[0]).not.toContain("Confirmation");
        expect(freshOne.prompts[0]).toContain("<worker_output>");
        expect(freshOne.prompts[0]).toContain("worker summary 2");
        expect(freshOne.prompts[0]).toContain("src/a-1.ts");
        expect(freshOne.prompts[0]).toContain("src/a-2.ts");
        expect(freshOne.prompts[1]).toContain("Recorded Worker actions in this round:\n<worker_actions>");
        expect(freshOne.prompts[1]).not.toContain("<new_worker_actions>");
        expect(freshOne.prompts[1]).toContain("<worker_output>");
        expect(freshOne.prompts[1]).toContain("worker summary 3");
        expect(freshOne.prompts[1]).toContain("src/a-3.ts");
        expect(freshOne.prompts[1]).not.toContain("src/a-1.ts");
        expect(freshOne.prompts[1]).not.toContain("<worker_task>");
        expect(worker.prompts[2]).toContain("fresh Verifier");
        expect(freshTwo.prompts[0]).toContain("# Verification Pass");
        expect(freshTwo.prompts[0]).not.toContain("Confirmation");
        expect(freshTwo.prompts[0]).toContain("<worker_output>");
        expect(freshTwo.prompts[0]).toContain("worker summary 3");
        expect(freshTwo.prompts[0]).toContain("src/a-1.ts");
        expect(freshTwo.prompts[0]).toContain("src/a-2.ts");
        expect(freshTwo.prompts[0]).toContain("src/a-3.ts");
    });

    it("reports no_changes without creating a verifier when the worker records no actions", async () => {
        const worker = new FakeWorker(() => []);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([]) },
        );

        expect(outcome.status).toBe("no_changes");
        expect(outcome.rounds).toBe(1);
        expect(outcome.workerOutput).toBe("worker summary 1");
        expect(outcome.verifierSummary).toBe("");
        expect(worker.calls).toBe(1);
    });

    it("routes a no-action Worker rebuttal back to the Verifier and completes clean after confirmation", async () => {
        const worker = new FakeWorker((round) => (round === 1 ? [writeA] : []));
        const warm = new FakeVerifier([changeRequestReport(), cleanReport]);
        const fresh = new FakeVerifier([cleanReport]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm, fresh]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(outcome.rounds).toBe(2);
        expect(outcome.freshPasses).toBe(1);
        expect(outcome.actions).toEqual([writeA]);
        expect(warm.calls).toBe(2);
        expect(warm.prompts[1]).toContain("worker summary 2");
        expect(warm.prompts[1]).toContain("(no write/edit/bash actions)");
        expect(fresh.calls).toBe(1);
    });

    it("keeps looping until max_rounds_reached when the Worker repeatedly takes no actions against change requests", async () => {
        const worker = new FakeWorker((round) => (round === 1 ? [writeA] : []));
        const warm = new FakeVerifier([changeRequestReport()]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { maxRounds: 3, verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("max_rounds_reached");
        expect(outcome.rounds).toBe(3);
        expect(warm.calls).toBe(3);
        expect(outcome.changeRequest).toBe("broken behavior");
        expect(outcome.workerOutput).toBe("worker summary 3");
    });

    it("clones warnings so a later delegation cannot mutate an earlier outcome", async () => {
        const taskSession = makeTaskSession(new FakeWorker(() => [writeA]));
        const first = await runInnerWorkerVerifierLoop(
            taskSession,
            "implement it",
            undefined,
            undefined,
            {
                verifierFactory: async (options) => {
                    options?.onWarning?.("first delegation warning");
                    return new FakeVerifier([cleanReport]);
                },
            },
        );

        const second = await runInnerWorkerVerifierLoop(
            taskSession,
            "follow up",
            undefined,
            undefined,
            {
                verifierFactory: async (options) => {
                    options?.onWarning?.("second delegation warning");
                    return new FakeVerifier([cleanReport]);
                },
            },
        );

        expect(first.warnings).toEqual(["first delegation warning"]);
        expect(second.warnings).toEqual(["second delegation warning"]);
    });

    it("stops at the round cap and returns the pending change request", async () => {
        const worker = new FakeWorker((round) => [{ kind: "write", path: `src/a-${round}.ts` }]);
        const warm = new FakeVerifier([changeRequestReport()]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { maxRounds: 2, verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("max_rounds_reached");
        expect(outcome.rounds).toBe(2);
        expect(warm.calls).toBe(2);
        expect(outcome.changeRequest).toBe("broken behavior");
        expect(outcome.freshPasses).toBe(0);
        expect(outcome.workerOutput).toBe("worker summary 2");
    });

    it("passes bash commands with exit status to the verifier", async () => {
        const worker = new FakeWorker(() => [{ kind: "bash", command: "pnpm test", exitCode: 0 }]);
        const warm = new FakeVerifier([cleanReport]);

        const outcome = await runInnerWorkerVerifierLoop(
            makeTaskSession(worker),
            "implement it",
            undefined,
            undefined,
            { verifierFactory: verifierFactory([warm]) },
        );

        expect(outcome.status).toBe("verified_clean");
        expect(outcome.freshPasses).toBe(0);
        expect(outcome.actions).toEqual([{ kind: "bash", command: "pnpm test", exitCode: 0 }]);
        expect(warm.prompts[0]).toContain("bash `pnpm test` (exit 0)");
    });
});

describe("startNewTaskSession", () => {
    it("keeps the Worker warm after a verification error", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const verifier = new FakeVerifier([
            {
                summary: "The Verifier finished without a verdict.",
                protocolError: "Missing submit_verdict.",
            },
        ]);
        const host: AgentHost = {
            createWorker: async () => worker,
            createVerifier: async () => verifier,
        };

        const { taskSession, outcome } = await startNewTaskSession(host, { task: "verbatim task" });

        expect(outcome.status).toBe("verification_error");
        expect(outcome.actions).toEqual([writeA]);
        expect(outcome.error).toContain("Verifier protocol failure");
        expect(taskSession.worker).toBe(worker);
        expect(worker.disposed).toBe(false);
        expect(verifier.disposed).toBe(true);
    });

    it("runs the host-neutral loop with a fake host", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const verifier = new FakeVerifier([cleanReport]);
        const host: AgentHost = {
            createWorker: async () => worker,
            createVerifier: async () => verifier,
        };

        const { taskSession, outcome } = await startNewTaskSession(host, { task: "verbatim task" });

        expect(taskSession.currentTask).toBe("verbatim task");
        expect(worker.prompts[0]).toBe("<task>\nverbatim task\n</task>");
        expect(outcome.status).toBe("verified_clean");
        expect(outcome.actions).toEqual([writeA]);
        expect(verifier.disposed).toBe(true);
    });

    it("rebinds warm Worker status and activity callbacks across follow-ups and clears them after each run", async () => {
        let workerOptions: Parameters<AgentHost["createWorker"]>[0];
        let turn = 0;
        const worker: WorkerAgent = {
            async prompt() {
                turn += 1;
                workerOptions?.onToolStart?.(`tool_${turn}`);
                workerOptions?.onActivity?.(`Worker: summary ${turn}`);
                return { text: `worker summary ${turn}`, actions: [writeA] };
            },
            dispose() {},
        };
        const host: AgentHost = {
            createWorker: async (options) => {
                workerOptions = options;
                return worker;
            },
            createVerifier: async () => new FakeVerifier([cleanReport]),
        };

        const firstStatuses: string[] = [];
        const firstActivities: string[] = [];
        const { taskSession } = await startNewTaskSession(
            host,
            { task: "verbatim task" },
            undefined,
            (message) => firstStatuses.push(message),
            (message) => firstActivities.push(message),
        );

        expect(firstStatuses).toContain("Starting Worker...");
        expect(firstStatuses).toContain("Worker: tool_1");
        expect(firstActivities).toContain("Starting Worker...");
        expect(firstActivities).toContain("Worker: summary 1");
        expect(taskSession.onStatus).toBeUndefined();
        expect(taskSession.onActivity).toBeUndefined();

        const followupStatuses: string[] = [];
        const followupActivities: string[] = [];
        await runInnerWorkerVerifierLoop(
            taskSession,
            "apply follow-up",
            (message) => followupStatuses.push(message),
            undefined,
            { onActivity: (message) => followupActivities.push(message) },
        );

        expect(followupStatuses).toContain("Worker: tool_2");
        expect(followupActivities).toContain("Worker: summary 2");
        expect(firstStatuses).not.toContain("Worker: tool_2");
        expect(firstActivities).not.toContain("Worker: summary 2");
        expect(taskSession.onStatus).toBeUndefined();
        expect(taskSession.onActivity).toBeUndefined();
    });
});

describe("formatFollowupWorkerPrompt", () => {
    it("wraps Lead follow-up instructions without redundant behavioral boilerplate", () => {
        expect(formatFollowupWorkerPrompt("Fix edge case X.")).toBe(
            "Follow-up instructions from the Lead:\n\n<lead_followup>\nFix edge case X.\n</lead_followup>",
        );
    });
});

describe("followupTaskSession", () => {
    it("increments followupCount, replaces currentTask for the Verifier, and prompts the warm Worker", async () => {
        const worker = new FakeWorker(() => [writeA]);
        const verifiers = [new FakeVerifier([cleanReport]), new FakeVerifier([cleanReport])];
        const host: AgentHost = {
            createWorker: async () => worker,
            createVerifier: verifierFactory([...verifiers]),
        };

        const { taskSession } = await startNewTaskSession(host, { task: "Initial brief." });
        const outcome = await followupTaskSession(taskSession, "Self-contained follow-up brief.");

        expect(outcome.status).toBe("verified_clean");
        expect(taskSession.followupCount).toBe(1);
        expect(taskSession.currentTask).toBe("Self-contained follow-up brief.");
        expect(worker.prompts[1]).toBe(
            "Follow-up instructions from the Lead:\n\n<lead_followup>\nSelf-contained follow-up brief.\n</lead_followup>",
        );
        expect(verifiers[1]?.prompts[0]).toContain("<worker_task>\nSelf-contained follow-up brief.\n</worker_task>");
        expect(verifiers[1]?.prompts[0]).not.toContain("Initial brief.");
    });
});
