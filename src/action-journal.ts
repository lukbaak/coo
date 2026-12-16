import { createHash } from "node:crypto";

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
    return `- ${action.kind} \`${action.path}\``;
}

function formatBashAction(action: BashAction, commandNumber: number): string {
    const command = action.command.replace(/\s*\n\s*/g, " ").trim();
    return `${commandNumber}. bash \`${command}\``;
}

function formatJournalSection(heading: string, lines: string[]): string {
    return `${heading}\n${lines.length === 0 ? "(none)" : lines.join("\n")}`;
}

export function formatActionJournal(actions: WorkerAction[]): string {
    if (actions.length === 0) return "(no write/edit/bash actions)";
    const fileLines = actions.filter(isFileAction).map(formatFileAction);
    const bashLines = actions
        .filter(isBashAction)
        .map((action, index) => formatBashAction(action, index + 1));
    return [
        formatJournalSection("Files written or edited:", fileLines),
        formatJournalSection("Commands executed:", bashLines),
    ].join("\n\n");
}

function bashCommandKey(command: string): string {
    const digest = createHash("sha256").update(command).digest("hex");
    return `bash\0${command.length}\0${digest}`;
}

function actionKey(action: WorkerAction): string {
    return action.kind === "bash"
        ? bashCommandKey(action.command)
        : `${action.kind}\0${action.path}`;
}

export function dedupeActions(actions: WorkerAction[]): WorkerAction[] {
    const seen = new Set<string>();
    const keptActions: WorkerAction[] = [];
    for (let index = actions.length - 1; index >= 0; index -= 1) {
        const action = actions[index]!;
        const key = actionKey(action);
        if (seen.has(key)) continue;
        seen.add(key);
        keptActions.push(action);
    }
    return keptActions.reverse();
}
