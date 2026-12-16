import type {
    ExtensionAPI,
    ExtensionContext,
    ExtensionToolContext,
    Theme,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHost } from "./agent-host.ts";
import type { DelegationOutcome } from "./orchestrator.ts";
import type { LeadToolsSource } from "./pi-host.ts";

const { createPiHostMock } = vi.hoisted(() => ({
    createPiHostMock: vi.fn<
        (extensionContext: ExtensionContext, leadTools?: LeadToolsSource) => Promise<AgentHost>
    >(),
}));

vi.mock("./pi-host.ts", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./pi-host.ts")>();
    return {
        ...actual,
        createPiHost: (...args: Parameters<typeof actual.createPiHost>) => createPiHostMock(...args),
    };
});

import cooExtension, { renderCooToolResult, reportDelegationFailure, writeHeadlessActivity } from "./index.ts";

afterEach(() => {
    createPiHostMock.mockReset();
});

describe("cooExtension", () => {
    it("keeps both coo tools active when the active tool list omits them", async () => {
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const tools = new Map<string, ToolDefinition<any, any, any>>();
        let activeTools: string[] = [];
        const allToolNames = [
            "read",
            "write",
            "edit",
            "powershell",
            "coo_start_task",
            "coo_followup_task",
        ];
        const extensionApi = {
            registerTool: (tool: ToolDefinition<any, any, any>) => {
                tools.set(tool.name, tool);
            },
            on: (event: string, handler: (...args: unknown[]) => unknown) => {
                handlers.set(event, handler);
            },
            getActiveTools: () => ["read", "write", "edit", "powershell", "coo_start_task"],
            getAllTools: () => allToolNames.map((name) => ({ name })),
            setActiveTools: (names: string[]) => {
                activeTools = names;
            },
        } as unknown as ExtensionAPI;

        cooExtension(extensionApi);
        const sessionStart = handlers.get("session_start");
        expect(sessionStart).toBeDefined();
        await sessionStart!({}, { hasUI: false } as ExtensionContext);

        expect(activeTools).toContain("read");
        expect(activeTools).toContain("write");
        expect(activeTools).toContain("edit");
        expect(activeTools).toContain("coo_start_task");
        expect(activeTools).toContain("coo_followup_task");
        expect(activeTools).not.toContain("powershell");

        expect(tools.get("coo_start_task")?.label).toBe("Start Task");
        expect(tools.get("coo_followup_task")?.label).toBe("Follow Up Task");
        expect(tools.get("coo_start_task")?.promptSnippet).toBe(
            "Delegate a state-changing task to a fresh Worker",
        );
        expect(tools.get("coo_followup_task")?.promptSnippet).toBe(
            "Send follow-up instructions to the active Worker",
        );
        expect(tools.get("coo_start_task")?.constrainedSampling).toEqual({
            type: "json_schema",
            strict: "prefer",
        });
        expect(tools.get("coo_followup_task")?.constrainedSampling).toEqual({
            type: "json_schema",
            strict: "prefer",
        });
        expect(tools.get("coo_start_task")?.renderResult).toBe(renderCooToolResult);
        expect(tools.get("coo_followup_task")?.renderResult).toBe(renderCooToolResult);
        expect(tools.get("coo_start_task")?.reachesTools?.({})).toBe("all");
        expect(tools.get("coo_followup_task")?.reachesTools?.({})).toBe("all");
    });

    it("updates and clears the active ExtensionToolContext across coo_start_task, coo_followup_task, and cleanup", async () => {
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
        const tools = new Map<string, ToolDefinition<any, any, any>>();
        const activeTools = ["read", "web_search", "coo_start_task", "coo_followup_task"];
        const allTools = [{ name: "web_search" }, { name: "coo_start_task" }, { name: "coo_followup_task" }];
        const extensionApi = {
            registerTool: (tool: ToolDefinition<any, any, any>) => {
                tools.set(tool.name, tool);
            },
            on: (event: string, handler: (...args: unknown[]) => unknown) => {
                handlers.set(event, handler);
            },
            getActiveTools: () => activeTools,
            getAllTools: () => allTools,
            setActiveTools: () => {},
        } as unknown as ExtensionAPI;

        cooExtension(extensionApi);

        const observedWorkerToolContexts: Array<ExtensionToolContext | undefined> = [];
        const observedVerifierToolContexts: Array<ExtensionToolContext | undefined> = [];
        let capturedLeadTools: LeadToolsSource | undefined;
        let workerDisposed = false;

        createPiHostMock.mockImplementation(async (_extensionContext, leadTools) => {
            capturedLeadTools = leadTools;
            return {
                createWorker: async () => ({
                    async prompt() {
                        observedWorkerToolContexts.push(leadTools?.getActiveToolContext());
                        return {
                            text: "updated",
                            actions: [{ kind: "write", path: "src/a.ts" }],
                        };
                    },
                    dispose() {
                        workerDisposed = true;
                    },
                }),
                createVerifier: async () => ({
                    async verify() {
                        observedVerifierToolContexts.push(leadTools?.getActiveToolContext());
                        return { summary: "clean" };
                    },
                    dispose() {},
                }),
            };
        });

        const startToolContext = { hasUI: false, mode: "interactive" } as unknown as ExtensionToolContext;
        const followupToolContext = { hasUI: false, mode: "interactive" } as unknown as ExtensionToolContext;

        const startTool = tools.get("coo_start_task")!;
        const followupTool = tools.get("coo_followup_task")!;

        await startTool.execute("call-1", { task: "Do task" }, undefined, undefined, startToolContext);

        expect(capturedLeadTools).toBeDefined();
        expect(capturedLeadTools?.getActiveTools()).toEqual(activeTools);
        expect(capturedLeadTools?.getAllTools()).toEqual(allTools);
        expect(observedWorkerToolContexts).toEqual([startToolContext]);
        expect(observedVerifierToolContexts).toEqual([startToolContext]);
        expect(capturedLeadTools?.getActiveToolContext()).toBeUndefined();

        await followupTool.execute(
            "call-2",
            { followupInstructions: "Refine task" },
            undefined,
            undefined,
            followupToolContext,
        );

        expect(observedWorkerToolContexts).toEqual([startToolContext, followupToolContext]);
        expect(observedVerifierToolContexts).toEqual([startToolContext, followupToolContext]);
        expect(capturedLeadTools?.getActiveToolContext()).toBeUndefined();
        expect(workerDisposed).toBe(false);

        const agentSettled = handlers.get("agent_settled")!;
        await agentSettled({}, { hasUI: false } as ExtensionContext);
        expect(workerDisposed).toBe(true);
        expect(capturedLeadTools?.getActiveToolContext()).toBeUndefined();

        await expect(
            followupTool.execute(
                "call-3",
                { followupInstructions: "After settle" },
                undefined,
                undefined,
                followupToolContext,
            ),
        ).rejects.toThrow("No active Worker session. Call coo_start_task first.");
    });

    it("clears the active ExtensionToolContext when coo_followup_task aborts or throws", async () => {
        const tools = new Map<string, ToolDefinition<any, any, any>>();
        const extensionApi = {
            registerTool: (tool: ToolDefinition<any, any, any>) => {
                tools.set(tool.name, tool);
            },
            on: () => {},
            getActiveTools: () => ["read", "web_search"],
            getAllTools: () => [{ name: "web_search" }],
            setActiveTools: () => {},
        } as unknown as ExtensionAPI;

        cooExtension(extensionApi);

        let capturedLeadTools: LeadToolsSource | undefined;
        let disposed = false;
        let callCount = 0;

        createPiHostMock.mockImplementation(async (_extensionContext, leadTools) => {
            capturedLeadTools = leadTools;
            return {
                createWorker: async () => ({
                    async prompt() {
                        callCount += 1;
                        if (callCount === 1) {
                            return { text: "no changes", actions: [] };
                        }
                        throw new Error("Task aborted.");
                    },
                    dispose() {
                        disposed = true;
                    },
                }),
                createVerifier: async () => ({
                    async verify() {
                        return { summary: "clean" };
                    },
                    dispose() {},
                }),
            };
        });

        const startToolContext = { hasUI: false, mode: "interactive" } as unknown as ExtensionToolContext;
        const followupToolContext = { hasUI: false, mode: "interactive" } as unknown as ExtensionToolContext;
        const abortController = new AbortController();
        abortController.abort();

        await tools.get("coo_start_task")!.execute("call-1", { task: "Start" }, undefined, undefined, startToolContext);
        expect(capturedLeadTools?.getActiveToolContext()).toBeUndefined();

        await expect(
            tools.get("coo_followup_task")!.execute(
                "call-2",
                { followupInstructions: "Aborted followup" },
                abortController.signal,
                undefined,
                followupToolContext,
            ),
        ).rejects.toThrow("coo_followup_task failed: Task aborted.");

        expect(capturedLeadTools?.getActiveToolContext()).toBeUndefined();
        expect(disposed).toBe(true);
    });

    it("writes headless activity to stderr line by line", () => {
        const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
        try {
            writeHeadlessActivity("Worker: first\nsecond");
            expect(stderrWrite.mock.calls.map(([chunk]) => String(chunk))).toEqual([
                "[coo] Worker: first\n",
                "[coo] second\n",
            ]);
        } finally {
            stderrWrite.mockRestore();
        }
    });

    it("notifies the UI or logs to stderr on worker and verification errors", () => {
        const notify = vi.fn();
        const uiExtensionContext = { hasUI: true, ui: { notify } } as unknown as ExtensionContext;
        const baseOutcome: Omit<DelegationOutcome, "status" | "error"> = {
            rounds: 1,
            freshPasses: 0,
            actions: [],
            workerOutput: "",
            verifierSummary: "",
            warnings: [],
        };

        reportDelegationFailure(uiExtensionContext, { ...baseOutcome, status: "verified_clean" });
        expect(notify).not.toHaveBeenCalled();

        reportDelegationFailure(uiExtensionContext, {
            ...baseOutcome,
            status: "verification_error",
            error: "provider unavailable",
        });
        expect(notify).toHaveBeenCalledWith("coo: Verifier failed: provider unavailable", "error");

        const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            reportDelegationFailure({ hasUI: false } as ExtensionContext, {
                ...baseOutcome,
                status: "worker_error",
                error: "timeout",
            });
            expect(consoleErrorSpy).toHaveBeenCalledWith("[coo] Worker failed: timeout");
        } finally {
            consoleErrorSpy.mockRestore();
        }
    });

    it("renders partial results from the tail, full logs when expanded, and finished results from the top", () => {
        const theme = {
            fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
        } as unknown as Theme;
        const makeRenderContext = (isError = false) =>
            ({
                isError,
                keyHint: (_binding: string, desc: string) => `[ctrl+o ${desc}]`,
            }) as unknown as Parameters<typeof renderCooToolResult>[3];
        const sourceLines = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`);
        const toolResult = { content: [{ type: "text" as const, text: sourceLines.join("\n") }], details: undefined };

        const partialCollapsed = renderCooToolResult(
            toolResult,
            { isPartial: true, expanded: false },
            theme,
            makeRenderContext(),
        ).render(80);
        expect(partialCollapsed[0]).toContain("4 earlier lines");
        expect(partialCollapsed[0]).toContain("ctrl+o to expand");
        expect(partialCollapsed[1]).toContain("line 5");
        expect(partialCollapsed[partialCollapsed.length - 1]).toContain("line 14");

        const partialExpanded = renderCooToolResult(
            toolResult,
            { isPartial: true, expanded: true },
            theme,
            makeRenderContext(),
        ).render(80);
        expect(partialExpanded).toHaveLength(14);
        expect(partialExpanded[0]).toContain("line 1");
        expect(partialExpanded[13]).toContain("line 14");

        const finishedCollapsed = renderCooToolResult(
            toolResult,
            { isPartial: false, expanded: false },
            theme,
            makeRenderContext(),
        ).render(80);
        expect(finishedCollapsed[0]).toContain("line 1");
        expect(finishedCollapsed[9]).toContain("line 10");
        expect(finishedCollapsed[10]).toContain("4 more lines");

        const errorLines = renderCooToolResult(
            { content: [{ type: "text", text: "boom" }], details: undefined },
            { isPartial: false, expanded: false },
            theme,
            makeRenderContext(true),
        ).render(80);
        expect(errorLines.map((line) => line.trimEnd())).toEqual(["<error>boom</error>"]);
        expect(
            renderCooToolResult(
                { content: [], details: undefined },
                { isPartial: true, expanded: false },
                theme,
                makeRenderContext(),
            ).render(80),
        ).toEqual([]);
    });
});
