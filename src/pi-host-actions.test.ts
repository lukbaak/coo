import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { actionFromToolResult } from "./pi-host.ts";

function result(overrides: Record<string, unknown>): ToolResultEvent {
    return {
        type: "tool_result",
        toolCallId: "call-1",
        toolName: "read",
        input: {},
        content: [],
        isError: false,
        ...overrides,
    } as unknown as ToolResultEvent;
}

describe("actionFromToolResult", () => {
    it("records successful write and edit paths", () => {
        expect(
            actionFromToolResult(result({ toolName: "write", input: { path: "src/a.ts" } })),
        ).toEqual({ kind: "write", path: "src/a.ts" });
        expect(
            actionFromToolResult(result({ toolName: "edit", input: { path: "src/b.ts" } })),
        ).toEqual({ kind: "edit", path: "src/b.ts" });
    });

    it("ignores failed write and edit calls", () => {
        expect(
            actionFromToolResult(
                result({ toolName: "write", input: { path: "src/a.ts" }, isError: true }),
            ),
        ).toBeUndefined();
        expect(
            actionFromToolResult(
                result({ toolName: "edit", input: { path: "src/b.ts" }, isError: true }),
            ),
        ).toBeUndefined();
    });

    it("records a successful bash command with exit status 0", () => {
        expect(
            actionFromToolResult(
                result({ toolName: "bash", input: { command: "pnpm test" } }),
            ),
        ).toEqual({ kind: "bash", command: "pnpm test", exitCode: 0 });
    });

    it("uses the structured bash exit code", () => {
        expect(
            actionFromToolResult(
                result({
                    toolName: "bash",
                    input: { command: "pnpm test" },
                    isError: true,
                    structuredContent: { exit_code: 7 },
                }),
            ),
        ).toEqual({ kind: "bash", command: "pnpm test", exitCode: 7 });
    });

    it("records null when a failing bash result has no structured exit code", () => {
        expect(
            actionFromToolResult(
                result({
                    toolName: "bash",
                    input: { command: "pnpm test" },
                    isError: true,
                    content: [{ type: "text", text: "Command exited with code 2" }],
                }),
            ),
        ).toEqual({ kind: "bash", command: "pnpm test", exitCode: null });
    });

    it("ignores unrelated tools", () => {
        expect(actionFromToolResult(result({ toolName: "read" }))).toBeUndefined();
        expect(actionFromToolResult(result({ toolName: "grep" }))).toBeUndefined();
        expect(
            actionFromToolResult(
                result({ toolName: "powershell", input: { command: "Remove-Item src/a.ts" } }),
            ),
        ).toBeUndefined();
    });
});
