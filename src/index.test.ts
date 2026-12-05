import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import cooExtension, { reportDelegationFailure } from "./index.ts";
import type { CycleOutcome } from "./orchestrator.ts";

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
        const pi = {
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

        cooExtension(pi);
        const sessionStart = handlers.get("session_start");
        expect(sessionStart).toBeDefined();
        await sessionStart!({}, { hasUI: false } as ExtensionContext);

        expect(activeTools).toContain("read");
        expect(activeTools).toContain("coo_start_task");
        expect(activeTools).toContain("coo_followup_task");
        expect(activeTools).not.toContain("write");
        expect(activeTools).not.toContain("edit");
        expect(activeTools).not.toContain("powershell");

        expect(tools.get("coo_start_task")?.constrainedSampling).toEqual({
            type: "json_schema",
            strict: "prefer",
        });
        expect(tools.get("coo_followup_task")?.constrainedSampling).toEqual({
            type: "json_schema",
            strict: "prefer",
        });
    });

    it("notifies the UI or logs to stderr on worker and verification errors", () => {
        const notify = vi.fn();
        const uiCtx = { hasUI: true, ui: { notify } } as unknown as ExtensionContext;
        const base: Omit<CycleOutcome, "status" | "error"> = {
            rounds: 1,
            freshPasses: 0,
            actions: [],
            workerOutput: "",
            verifierSummary: "",
            warnings: [],
        };

        reportDelegationFailure(uiCtx, { ...base, status: "verified_clean" });
        expect(notify).not.toHaveBeenCalled();

        reportDelegationFailure(uiCtx, {
            ...base,
            status: "verification_error",
            error: "provider unavailable",
        });
        expect(notify).toHaveBeenCalledWith("coo: Verifier failed: provider unavailable", "error");

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
            reportDelegationFailure({ hasUI: false } as ExtensionContext, {
                ...base,
                status: "worker_error",
                error: "timeout",
            });
            expect(errorSpy).toHaveBeenCalledWith("[coo] Worker failed: timeout");
        } finally {
            errorSpy.mockRestore();
        }
    });
});
