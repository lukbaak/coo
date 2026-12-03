import { describe, expect, it } from "vitest";
import { dedupeActions, formatActionJournal } from "./action-journal.ts";

describe("formatActionJournal", () => {
    it("formats write/edit paths and bash commands with exit status", () => {
        const text = formatActionJournal([
            { kind: "write", path: "src/a.ts" },
            { kind: "edit", path: "src/b.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 1 },
        ]);

        expect(text).toContain("1. write `src/a.ts`");
        expect(text).toContain("2. edit `src/b.ts`");
        expect(text).toContain("3. bash `pnpm test` (exit 1)");
    });

    it("shows unknown exit status when none was reported", () => {
        const text = formatActionJournal([{ kind: "bash", command: "ssh host deploy", exitCode: null }]);

        expect(text).toContain("bash `ssh host deploy` (exit unknown)");
    });

    it("reports an empty journal", () => {
        expect(formatActionJournal([])).toBe("(no write/edit/bash actions)");
    });

    it("truncates a journal that exceeds the character budget", () => {
        const text = formatActionJournal(
            [
                { kind: "write", path: "src/a.ts" },
                { kind: "write", path: "src/b.ts" },
            ],
            20,
        );

        expect(text).toContain("1 older action omitted");
        expect(text).toContain("src/b.ts");
        expect(text).not.toContain("src/a.ts");
    });
});

describe("dedupeActions", () => {
    it("keeps only the latest occurrence of each action", () => {
        const deduped = dedupeActions([
            { kind: "write", path: "src/a.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 0 },
            { kind: "write", path: "src/b.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 1 },
            { kind: "write", path: "src/a.ts" },
        ]);

        expect(deduped).toEqual([
            { kind: "write", path: "src/b.ts" },
            { kind: "bash", command: "pnpm test", exitCode: 1 },
            { kind: "write", path: "src/a.ts" },
        ]);
    });

    it("treats write and edit as distinct actions", () => {
        const deduped = dedupeActions([
            { kind: "write", path: "src/a.ts" },
            { kind: "edit", path: "src/a.ts" },
            { kind: "write", path: "src/a.ts" },
        ]);

        expect(deduped).toEqual([
            { kind: "edit", path: "src/a.ts" },
            { kind: "write", path: "src/a.ts" },
        ]);
    });
});
