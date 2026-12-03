/**
 * Minimal record of the worker's state-changing tool actions.
 *
 * The journal deliberately keeps only pointers: write/edit paths and bash
 * commands with exit status. The Verifier reconstructs the actual changes from the
 * current workspace.
 */

export type WorkerAction =
    | { kind: "write"; path: string }
    | { kind: "edit"; path: string }
    | { kind: "bash"; command: string; exitCode: number | null };

const MAX_COMMAND_CHARS = 500;
const MAX_PATH_CHARS = 500;
const DEFAULT_MAX_JOURNAL_CHARS = 12_000;

function clip(text: string, maxChars: number): string {
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars)}...[truncated]`;
}

function formatAction(action: WorkerAction, index: number): string {
    if (action.kind === "bash") {
        const command = action.command.replace(/\s*\n\s*/g, " ").trim();
        return `${index}. bash \`${clip(command, MAX_COMMAND_CHARS)}\` (exit ${action.exitCode ?? "unknown"})`;
    }
    return `${index}. ${action.kind} \`${clip(action.path, MAX_PATH_CHARS)}\``;
}

export function formatActionJournal(
    actions: WorkerAction[],
    maxChars = DEFAULT_MAX_JOURNAL_CHARS,
): string {
    if (actions.length === 0) return "(no write/edit/bash actions)";

    const lines = actions.map((action, index) => formatAction(action, index + 1));
    const kept: string[] = [];
    let used = 0;
    for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]!;
        const isNewest = index === lines.length - 1;
        if (!isNewest && used + line.length + 1 > maxChars) {
            const older = index + 1;
            kept.unshift(`... [${older} older action${older === 1 ? "" : "s"} omitted] ...`);
            break;
        }
        kept.unshift(line);
        used += line.length + 1;
    }
    return kept.join("\n");
}

function actionKey(action: WorkerAction): string {
    return action.kind === "bash"
        ? `bash\0${action.command}`
        : `${action.kind}\0${action.path}`;
}

/**
 * Keep only the latest occurrence of each action, preserving the order of
 * those latest occurrences. Write and edit are distinct actions; bash commands
 * are keyed by the command text.
 */
export function dedupeActions(actions: WorkerAction[]): WorkerAction[] {
    const seen = new Set<string>();
    const kept: WorkerAction[] = [];
    for (let index = actions.length - 1; index >= 0; index -= 1) {
        const action = actions[index]!;
        const key = actionKey(action);
        if (seen.has(key)) continue;
        seen.add(key);
        kept.push(action);
    }
    return kept.reverse();
}
