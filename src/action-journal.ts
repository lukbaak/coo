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

function formatAction(action: WorkerAction, index: number): string {
    if (action.kind === "bash") {
        const command = action.command.replace(/\s*\n\s*/g, " ").trim();
        return `${index}. bash \`${command}\` (exit ${action.exitCode ?? "unknown"})`;
    }
    return `${index}. ${action.kind} \`${action.path}\``;
}

export function formatActionJournal(actions: WorkerAction[]): string {
    if (actions.length === 0) return "(no write/edit/bash actions)";
    return actions.map((action, index) => formatAction(action, index + 1)).join("\n");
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
