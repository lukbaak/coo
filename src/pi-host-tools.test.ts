import { describe, expect, it } from "vitest";
import { verifierToolSetError } from "./pi-host.ts";

const VERIFIER_TOOLS = [
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "find",
    "ls",
    "submit_verdict",
];
const TOOL_SET_ERROR = "Verifier session did not activate the expected verification tool set.";

describe("verifierToolSetError", () => {
    it("accepts the expected Verifier tool set", () => {
        expect(verifierToolSetError(VERIFIER_TOOLS)).toBeUndefined();
    });

    it("requires every expected Verifier tool", () => {
        for (const tool of VERIFIER_TOOLS) {
            expect(verifierToolSetError(VERIFIER_TOOLS.filter((name) => name !== tool))).toBe(
                TOOL_SET_ERROR,
            );
        }
    });

    it("rejects denied tools", () => {
        for (const tool of ["powershell", "coo_start_task", "coo_followup_task"]) {
            expect(verifierToolSetError([...VERIFIER_TOOLS, tool])).toBe(TOOL_SET_ERROR);
        }
    });
});
