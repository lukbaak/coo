import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import cooExtension from "./index.ts";

describe("cooExtension", () => {
    it("keeps both coo tools active when the active tool list omits them", async () => {
        const handlers = new Map<string, (...args: unknown[]) => unknown>();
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
            registerTool: () => {},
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
    });
});
