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
