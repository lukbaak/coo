import { describe, expect, it } from "vitest";
import { dedupeActions, formatActionJournal } from "./action-journal.ts";

describe("formatActionJournal", () => {
    it("formats write/edit paths and bash commands with exit status", () => {
        const formattedJournal = formatActionJournal([
            { kind: "write", path: "src/a.ts" },
            { kind: "edit", path: "src/b.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 1 },
        ]);

        expect(formattedJournal).toContain("1. write `src/a.ts`");
        expect(formattedJournal).toContain("2. edit `src/b.ts`");
        expect(formattedJournal).toContain("3. bash `pnpm test` (exit 1)");
    });

    it("shows unknown exit status when none was reported", () => {
        const formattedJournal = formatActionJournal([{ kind: "bash", command: "ssh host deploy", exitCode: null }]);

        expect(formattedJournal).toContain("bash `ssh host deploy` (exit unknown)");
    });

    it("reports an empty journal", () => {
        expect(formatActionJournal([])).toBe("(no write/edit/bash actions)");
    });

    it("does not truncate long commands or paths", () => {
        const path = `src/${"a".repeat(900)}.ts`;
        const command = `printf ${"x".repeat(900)}`;
        const formattedJournal = formatActionJournal([
            { kind: "write", path },
            { kind: "bash", command, exitCode: 1 },
        ]);

        expect(formattedJournal).toContain(path);
        expect(formattedJournal).toContain(command);
    });

    it("keeps every action in a large journal", () => {
        const bashActions = Array.from({ length: 100 }, (_, index) => ({
            kind: "bash" as const,
            command: `command-${index} ${"x".repeat(450)}`,
            exitCode: 0,
        }));
        const formattedJournal = formatActionJournal([{ kind: "write", path: "src/a.ts" }, ...bashActions]);

        expect(formattedJournal).toContain("write `src/a.ts`");
        expect(formattedJournal).toContain("command-0 ");
        expect(formattedJournal).toContain("command-99 ");
        expect(formattedJournal).not.toContain("omitted");
    });
});

describe("dedupeActions", () => {
    it("keeps only the latest occurrence of each action", () => {
        const deduplicatedActions = dedupeActions([
            { kind: "write", path: "src/a.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 0 },
            { kind: "write", path: "src/b.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 1 },
            { kind: "write", path: "src/a.ts" },
        ]);

        expect(deduplicatedActions).toEqual([
            { kind: "write", path: "src/b.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 1 },
            { kind: "write", path: "src/a.ts" },
        ]);
    });

    it("treats write and edit as distinct actions", () => {
        const deduplicatedActions = dedupeActions([
            { kind: "write", path: "src/a.ts" },
            { kind: "edit", path: "src/a.ts" },
            { kind: "write", path: "src/a.ts" },
        ]);

        expect(deduplicatedActions).toEqual([
            { kind: "edit", path: "src/a.ts" },
            { kind: "write", path: "src/a.ts" },
        ]);
    });
});
