import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { actionFromToolResult } from "./subagent.ts";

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

    it("parses a failing bash command's exit code from the result text", () => {
        expect(
            actionFromToolResult(
                result({
                    toolName: "bash",
                    input: { command: "pnpm test" },
                    isError: true,
                    content: [{ type: "text", text: "Command exited with code 2" }],
                }),
            ),
        ).toEqual({ kind: "bash", command: "pnpm test", exitCode: 2 });
    });

    it("uses null when no exit code is available", () => {
        expect(
            actionFromToolResult(
                result({
                    toolName: "bash",
                    input: { command: "ssh host deploy" },
                    isError: true,
                    content: [{ type: "text", text: "Command terminated without an exit code" }],
                }),
            ),
        ).toEqual({ kind: "bash", command: "ssh host deploy", exitCode: null });
    });

    it("ignores unrelated tools", () => {
        expect(actionFromToolResult(result({ toolName: "read" }))).toBeUndefined();
        expect(actionFromToolResult(result({ toolName: "grep" }))).toBeUndefined();
    });
});
