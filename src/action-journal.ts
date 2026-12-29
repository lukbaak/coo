import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const WORKER_ACTION_JOURNAL_DIRECTORY = ".agents/tmp/coo/worker-actions";

export type WorkerAction =
    | { kind: "write"; path: string }
    | { kind: "edit"; path: string }
    | { kind: "bash"; command: string };

type FileAction = Extract<WorkerAction, { kind: "write" | "edit" }>;
type BashAction = Extract<WorkerAction, { kind: "bash" }>;

function isFileAction(action: WorkerAction): action is FileAction {
    return action.kind !== "bash";
}

function isBashAction(action: WorkerAction): action is BashAction {
    return action.kind === "bash";
}

function formatFileAction(action: FileAction): string {
    return `- ${action.path}`;
}

function formatBashAction(action: BashAction, commandNumber: number): string {
    const command = action.command.replace(/\s*\n\s*/g, " ").trim();
    return `${commandNumber}. ${command}`;
}

function formatJournalSection(heading: string, lines: string[]): string {
    return `${heading}\n${lines.length === 0 ? "(none)" : lines.join("\n")}`;
}

export function formatActionJournal(actions: WorkerAction[]): string {
    if (actions.length === 0) return "(no write/edit/bash actions)";
    const fileLines = actions.filter(isFileAction).map(formatFileAction);
    const bashLines = actions
        .filter(isBashAction)
        .reverse()
        .map((action, index) => formatBashAction(action, index + 1));
    return [
        formatJournalSection("Files written or edited:", fileLines),
        formatJournalSection("Commands executed (newest first):", bashLines),
    ].join("\n\n");
}

export function dedupeFilePathsInActions(actions: WorkerAction[]): WorkerAction[] {
    const seenFilePaths = new Set<string>();
    const keptActions: WorkerAction[] = [];
    for (let index = actions.length - 1; index >= 0; index -= 1) {
        const action = actions[index]!;
        if (isFileAction(action)) {
            if (seenFilePaths.has(action.path)) continue;
            seenFilePaths.add(action.path);
        }
        keptActions.push(action);
    }
    return keptActions.reverse();
}

export interface ActionJournalFile {
    callNumber: number;
    relativePath: string;
    absolutePath: string;
}

export function createActionJournalFile(
    cwd: string,
    callNumber: number,
    runId: string = randomUUID(),
): ActionJournalFile {
    const fileName = `action-journal-${callNumber}.txt`;
    return {
        callNumber,
        relativePath: `${WORKER_ACTION_JOURNAL_DIRECTORY}/${runId}/${fileName}`,
        absolutePath: join(cwd, WORKER_ACTION_JOURNAL_DIRECTORY, runId, fileName),
    };
}

export async function writeActionJournalFile(
    actionJournalFile: ActionJournalFile,
    actions: WorkerAction[],
): Promise<void> {
    await mkdir(dirname(actionJournalFile.absolutePath), { recursive: true });
    await writeFile(
        actionJournalFile.absolutePath,
        `${formatActionJournal(dedupeFilePathsInActions(actions))}\n`,
        "utf8",
    );
}

export class DelegationActionJournalStore {
    private readonly createRunId: () => string;
    private currentRunId: string | undefined;
    private nextCallNumber = 1;
    private directories = new Set<string>();

    constructor(createRunId: () => string = randomUUID) {
        this.createRunId = createRunId;
    }

    reserve(cwd: string): ActionJournalFile {
        const runId = (this.currentRunId ??= this.createRunId());
        const actionJournalFile = createActionJournalFile(cwd, this.nextCallNumber, runId);
        this.nextCallNumber += 1;
        this.directories.add(dirname(actionJournalFile.absolutePath));
        return actionJournalFile;
    }

    async clear(): Promise<void> {
        const directories = [...this.directories];
        this.directories.clear();
        this.currentRunId = undefined;
        this.nextCallNumber = 1;
        await Promise.all(
            directories.map(async (directory) => {
                try {
                    await rm(directory, { recursive: true, force: true });
                } catch {
                }
            }),
        );
    }
}
