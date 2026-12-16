import type { AgentSessionEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
    actionFromToolResult,
    activityFromSessionEvent,
    toVerifierReport,
    verdictSchema,
} from "./pi-host.ts";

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

    it("ignores unrelated and forwarded extension tools", () => {
        expect(actionFromToolResult(result({ toolName: "read" }))).toBeUndefined();
        expect(actionFromToolResult(result({ toolName: "grep" }))).toBeUndefined();
        expect(
            actionFromToolResult(
                result({ toolName: "powershell", input: { command: "Remove-Item src/a.ts" } }),
            ),
        ).toBeUndefined();
        expect(
            actionFromToolResult(
                result({ toolName: "web_search", input: { query: "pi coding agent" } }),
            ),
        ).toBeUndefined();
        expect(
            actionFromToolResult(
                result({ toolName: "web_fetch", input: { url: "https://example.com" } }),
            ),
        ).toBeUndefined();
        expect(
            actionFromToolResult(
                result({ toolName: "mcp__docs__search", input: { query: "extensions" } }),
            ),
        ).toBeUndefined();
    });
});

describe("submit_verdict schema and mapping", () => {
    it("accepts clean and changes_requested verdicts and rejects invalid shapes", () => {
        expect(Value.Check(verdictSchema, { verdict: "clean", report: "Verified tests pass." })).toBe(true);
        expect(
            Value.Check(verdictSchema, {
                verdict: "changes_requested",
                report: "Fix null dereference at src/a.ts:12.",
            }),
        ).toBe(true);
        expect(Value.Check(verdictSchema, { verdict: "approved", report: "ok" })).toBe(false);
        expect(Value.Check(verdictSchema, { verdict: "clean" })).toBe(false);
        expect(
            Value.Check(verdictSchema, { verdict: "clean", report: "ok", extra: true }),
        ).toBe(false);
    });

    it("maps verdict parameters to VerifierReport and rejects blank reports", () => {
        expect(toVerifierReport({ verdict: "clean", report: "  All checks pass.  " })).toEqual({
            summary: "All checks pass.",
        });
        expect(
            toVerifierReport({ verdict: "changes_requested", report: "  Fix src/a.ts:10.  " }),
        ).toEqual({
            changeRequest: "Fix src/a.ts:10.",
        });
        expect(() => toVerifierReport({ verdict: "clean", report: "   " })).toThrow(
            "submit_verdict requires a non-empty report.",
        );
    });
});

describe("activityFromSessionEvent", () => {
    const now = new Date("2026-12-15T23:27:45.000Z");

    it("formats tool_execution_start events with a timestamp and agent label", () => {
        const event = {
            type: "tool_execution_start",
            toolCallId: "call-1",
            toolName: "read",
            args: {},
        } as unknown as AgentSessionEvent;

        expect(activityFromSessionEvent("Worker", event, now)).toBe(
            "[23:27:45Z] Worker: read",
        );
        expect(activityFromSessionEvent("Verifier", event, now)).toBe(
            "[23:27:45Z] Verifier: read",
        );
    });

    it("formats activity timestamps as UTC HH:MM:SSZ", () => {
        const event = {
            type: "tool_execution_start",
            toolCallId: "call-1",
            toolName: "read",
            args: {},
        } as unknown as AgentSessionEvent;

        expect(
            activityFromSessionEvent("Worker", event, new Date("2026-12-16T00:05:09.999Z")),
        ).toBe("[00:05:09Z] Worker: read");
        expect(activityFromSessionEvent("Worker", event, now)).toMatch(
            /^\[\d{2}:\d{2}:\d{2}Z\] Worker: read$/,
        );

        const localTime = new Date(2026, 11, 15, 23, 27, 45);
        const utc = [
            localTime.getUTCHours(),
            localTime.getUTCMinutes(),
            localTime.getUTCSeconds(),
        ]
            .map((part) => String(part).padStart(2, "0"))
            .join(":");
        expect(activityFromSessionEvent("Worker", event, localTime)).toBe(
            `[${utc}Z] Worker: read`,
        );
    });

    it("includes the full bash command without truncation", () => {
        const command = "npm run validate -- --flag " + "x".repeat(300);
        const event = {
            type: "tool_execution_start",
            toolCallId: "call-1",
            toolName: "bash",
            args: { command },
        } as unknown as AgentSessionEvent;

        expect(activityFromSessionEvent("Worker", event, now)).toBe(
            `[23:27:45Z] Worker: bash — ${command}`,
        );
    });

    it("formats tool_execution_end events with duration and error state", () => {
        const finished = {
            type: "tool_execution_end",
            toolCallId: "call-1",
            toolName: "bash",
            result: {},
            isError: false,
            durationMs: 1500,
        } as unknown as AgentSessionEvent;

        expect(activityFromSessionEvent("Worker", finished, now)).toBe(
            "[23:27:45Z] Worker: bash finished in 1.5s",
        );

        const failed = { ...finished, isError: true, durationMs: 250 };
        expect(activityFromSessionEvent("Worker", failed, now)).toBe(
            "[23:27:45Z] Worker: bash finished in 250ms (error)",
        );
    });

    it("rounds duration boundaries without overflowing units", () => {
        const endEvent = (durationMs: number) =>
            ({
                type: "tool_execution_end",
                toolCallId: "call-1",
                toolName: "bash",
                result: {},
                isError: false,
                durationMs,
            }) as unknown as AgentSessionEvent;

        const cases: Array<[number, string]> = [
            [999, "999ms"],
            [999.6, "1.0s"],
            [59_949, "59.9s"],
            [59_960, "1m0s"],
            [60_000, "1m0s"],
            [119_400, "1m59s"],
            [119_600, "2m0s"],
        ];

        for (const [durationMs, expected] of cases) {
            expect(activityFromSessionEvent("Worker", endEvent(durationMs), now)).toBe(
                `[23:27:45Z] Worker: bash finished in ${expected}`,
            );
        }
    });

    it("formats completed single-line and multi-line assistant messages and skips non-text parts", () => {
        const single = {
            type: "message_end",
            message: {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "internal reasoning" },
                    { type: "text", text: "  Checked src/index.ts.  " },
                    { type: "toolCall", id: "1", name: "read", arguments: {} },
                ],
            },
        } as unknown as AgentSessionEvent;
        expect(activityFromSessionEvent("Worker", single)).toBe("Worker: Checked src/index.ts.");

        const multi = {
            type: "message_end",
            message: {
                role: "assistant",
                content: [
                    { type: "text", text: "Updated two files:" },
                    { type: "text", text: "- src/a.ts\n- src/b.ts" },
                ],
            },
        } as unknown as AgentSessionEvent;
        expect(activityFromSessionEvent("Verifier", multi)).toBe(
            "Verifier:\nUpdated two files:\n- src/a.ts\n- src/b.ts",
        );
    });

    it("ignores blank assistant messages, non-assistant messages, and streaming update events", () => {
        expect(
            activityFromSessionEvent("Worker", {
                type: "message_end",
                message: { role: "assistant", content: [{ type: "text", text: "   " }] },
            } as unknown as AgentSessionEvent),
        ).toBeUndefined();
        expect(
            activityFromSessionEvent("Worker", {
                type: "message_end",
                message: { role: "user", content: [{ type: "text", text: "prompt" }] },
            } as unknown as AgentSessionEvent),
        ).toBeUndefined();
        expect(
            activityFromSessionEvent("Worker", {
                type: "message_update",
                message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
            } as unknown as AgentSessionEvent),
        ).toBeUndefined();
    });
});
