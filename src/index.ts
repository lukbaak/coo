import {
    ModelRuntime,
    ModelSelectorComponent,
    UserMessageComponent,
    getMarkdownTheme,
    truncateToVisualLines,
    type AgentToolResult,
    type AgentToolUpdateCallback,
    type ExtensionAPI,
    type ExtensionCommandContext,
    type ExtensionContext,
    type ExtensionToolContext,
    type Theme,
    type ToolDefinition,
    type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
    extractLeadReviewContext,
    formatLeadVerifierHandoffMessage,
    formatLeadVerifierReportForUser,
    isLeadVerifierHandoffText,
    LEAD_VERIFIER_REPORT_ENTRY_TYPE,
    LeadVerifierSessionStore,
} from "./lead-verifier.ts";
import {
    followupTaskSession,
    startNewTaskSession,
    type ActiveTaskSession,
    type DelegationOutcome,
} from "./orchestrator.ts";
import { createPiHost, resolveVerifierModelSelection } from "./pi-host.ts";
import { LEAD_SYSTEM_SECTION } from "./prompts.ts";
import { formatOutcomeForLead, toToolDetails } from "./report.ts";
import {
    formatIdleLeadStatus,
    isResetKeyword,
    mergeSessionVerifierOverrides,
    parseThinkingLevel,
    readSessionVerifierOverrides,
    resolveEffectiveVerifierOverrides,
    VALID_THINKING_LEVELS,
    VERIFIER_MODEL_FLAG,
    VERIFIER_OVERRIDE_ENTRY_TYPE,
    VERIFIER_THINKING_FLAG,
    type SessionVerifierOverrides,
    type ThinkingLevel,
    type VerifierModelOverrides,
} from "./verifier-overrides.ts";

const LEAD_DENY_TOOLS = new Set(["powershell", "submit_verdict"]);
const RESULT_PREVIEW_LINES = 10;
const VERIFIER_MODEL_COMMAND = "coo-verifier-model";
const VERIFIER_THINKING_COMMAND = "coo-verifier-thinking";
const LEAD_VERIFIER_REVIEW_COMMAND = "coo-review";

export function resolveVerifierOverrides(
    getFlagValue: (name: string) => boolean | string | undefined,
    env: Readonly<Record<string, string | undefined>> = process.env,
    sessionOverrides: SessionVerifierOverrides = {},
): VerifierModelOverrides {
    return resolveEffectiveVerifierOverrides(getFlagValue, sessionOverrides, env);
}

function buildThinkingSelectOptions(
    activeThinkingOverride: string | undefined,
    leadThinkingLevel: ExtensionContext["thinkingLevel"],
): Array<{ optionLabel: string; value: ThinkingLevel | null }> {
    const normalizedOverride = activeThinkingOverride ? parseThinkingLevel(activeThinkingOverride) : undefined;
    const inheritMark = normalizedOverride === undefined ? "✓ " : "  ";
    const leadLabel = leadThinkingLevel ?? "default";
    return [
        {
            optionLabel: `${inheritMark}inherit (${leadLabel})`,
            value: null,
        },
        ...VALID_THINKING_LEVELS.map((level) => ({
            optionLabel: `${normalizedOverride === level ? "✓ " : "  "}${level}`,
            value: level,
        })),
    ];
}

function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function writeHeadlessActivity(message: string): void {
    for (const line of message.split("\n")) {
        process.stderr.write(`[coo] ${line}\n`);
    }
}

export function reportDelegationFailure(
    extensionContext: ExtensionContext,
    outcome: DelegationOutcome,
): void {
    if (outcome.status !== "worker_error" && outcome.status !== "verification_error") return;
    const label = outcome.status === "worker_error" ? "Worker failed" : "Verifier failed";
    const detail = outcome.error?.trim() ? `: ${outcome.error.trim()}` : ".";
    if (extensionContext.hasUI) extensionContext.ui.notify(`coo: ${label}${detail}`, "error");
    else console.error(`[coo] ${label}${detail}`);
}

type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

interface ToolContextHandle {
    current: ExtensionToolContext | undefined;
}

interface ActiveDelegation {
    taskSession: ActiveTaskSession;
    toolContextHandle: ToolContextHandle;
}

export function renderCooToolResult(
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    renderContext: ToolRenderContext,
) {
    const normalizedText = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .replace(/\r\n/g, "\n")
        .replace(/\r/g, "")
        .replace(/\t/g, "   ");
    const color = renderContext.isError ? "error" : "toolOutput";
    const styledText = normalizedText
        ? normalizedText
              .split("\n")
              .map((line) => theme.fg(color, line))
              .join("\n")
        : "";
    const previewAnchor = options.isPartial ? "end" : "start";
    let cachedRenderWidth: number | undefined;
    let cachedRenderedLines: string[] | undefined;

    return {
        render(width: number): string[] {
            if (!styledText || width <= 0) return [];
            if (cachedRenderedLines !== undefined && cachedRenderWidth === width) return cachedRenderedLines;
            if (options.expanded) {
                cachedRenderedLines = [
                    ...truncateToVisualLines(styledText, Number.POSITIVE_INFINITY, width, 0, "start").visualLines,
                ];
            } else {
                const preview = truncateToVisualLines(styledText, RESULT_PREVIEW_LINES, width, 0, previewAnchor);
                const previewLines = [...preview.visualLines];
                if (preview.skippedCount > 0) {
                    const truncationLabel =
                        previewAnchor === "end"
                            ? `... (${preview.skippedCount} earlier lines,`
                            : `... (${preview.skippedCount} more lines,`;
                    const hintText = `${theme.fg("muted", truncationLabel)} ${renderContext.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
                    const hintLine = truncateToVisualLines(hintText, 1, width, 0, "start").visualLines[0] ?? "";
                    if (hintLine) {
                        if (previewAnchor === "end") previewLines.unshift(hintLine);
                        else previewLines.push(hintLine);
                    }
                }
                cachedRenderedLines = previewLines;
            }
            cachedRenderWidth = width;
            return cachedRenderedLines;
        },
        invalidate(): void {
            cachedRenderWidth = undefined;
            cachedRenderedLines = undefined;
        },
    };
}

export default function cooExtension(extensionApi: ExtensionAPI): void {
    let activeDelegation: ActiveDelegation | null = null;
    let delegationInFlight = false;
    let reviewInFlight = false;
    let clearLeadVerifierAfterReview = false;
    let awaitingLeadResponseForReviewHandoff = false;
    let activeReviewAbortController: AbortController | null = null;
    let activeReviewCompletion: Promise<void> | null = null;
    let sessionVerifierOverrides: SessionVerifierOverrides = {};
    const leadVerifierSessionStore = new LeadVerifierSessionStore();

    extensionApi.registerEntryRenderer<string>(LEAD_VERIFIER_REPORT_ENTRY_TYPE, (entry) => {
        if (!entry.data || typeof entry.data !== "string") return undefined;
        return new UserMessageComponent(formatLeadVerifierReportForUser(entry.data), getMarkdownTheme(), 1);
    });

    function getCurrentVerifierOverrides(): VerifierModelOverrides {
        return resolveVerifierOverrides((name) => extensionApi.getFlag(name), process.env, sessionVerifierOverrides);
    }

    function setStatus(extensionContext: ExtensionContext, text: string | undefined): void {
        if (extensionContext.hasUI) extensionContext.ui.setStatus("coo", text);
    }

    function setIdleStatus(extensionContext: ExtensionContext): void {
        setStatus(extensionContext, formatIdleLeadStatus(getCurrentVerifierOverrides()));
    }

    function persistVerifierOverrides(
        patch: SessionVerifierOverrides,
        extensionContext: ExtensionContext,
    ): void {
        sessionVerifierOverrides = mergeSessionVerifierOverrides(sessionVerifierOverrides, patch);
        extensionApi.appendEntry(VERIFIER_OVERRIDE_ENTRY_TYPE, patch);
        setIdleStatus(extensionContext);
    }

    function setOutcomeStatus(extensionContext: ExtensionContext, outcome: DelegationOutcome): void {
        if (outcome.status === "worker_error") setStatus(extensionContext, "coo: worker failed — awaiting Lead");
        else if (outcome.status === "verification_error") setStatus(extensionContext, "coo: verifier failed — awaiting Lead");
        else setStatus(extensionContext, "coo: awaiting Lead sign-off");
    }

    function clearActiveDelegation(extensionContext?: ExtensionContext): void {
        const delegation = activeDelegation;
        activeDelegation = null;
        if (delegation) {
            delegation.toolContextHandle.current = undefined;
            try {
                delegation.taskSession.worker.dispose();
            } catch {
            }
        }
        if (extensionContext) setStatus(extensionContext, undefined);
    }

    function clearLeadVerifierSessionNow(): void {
        clearLeadVerifierAfterReview = false;
        leadVerifierSessionStore.clearRetainedSession();
    }

    function resetLeadVerifierReviewState(): Promise<void> | undefined {
        awaitingLeadResponseForReviewHandoff = false;
        if (!reviewInFlight) {
            clearLeadVerifierSessionNow();
            return undefined;
        }
        clearLeadVerifierAfterReview = true;
        activeReviewAbortController?.abort();
        return activeReviewCompletion ?? undefined;
    }

    function reportLeadVerifierError(extensionContext: ExtensionContext, error: unknown): void {
        const detail = errorText(error);
        if (extensionContext.hasUI) extensionContext.ui.notify(`Lead-Verifier review failed: ${detail}`, "error");
        else console.error(`[coo] Lead-Verifier review failed: ${detail}`);
    }

    function reportLeadVerifierWarning(extensionContext: ExtensionContext, message: string): void {
        if (extensionContext.hasUI) extensionContext.ui.notify(message, "warning");
        else writeHeadlessActivity(message);
    }

    function displayLeadVerifierReview(extensionContext: ExtensionContext, report: string): void {
        const formattedReport = formatLeadVerifierReportForUser(report);
        extensionApi.appendEntry<string>(LEAD_VERIFIER_REPORT_ENTRY_TYPE, report);
        if (extensionContext.hasUI && extensionContext.mode === "tui") return;
        if (extensionContext.hasUI) {
            extensionContext.ui.notify(formattedReport, "info");
            return;
        }
        writeHeadlessActivity(formattedReport);
    }

    function confirmLeadVerifierReport(
        extensionContext: ExtensionContext,
        signal: AbortSignal,
    ): Promise<boolean> {
        if (signal.aborted) return Promise.resolve(false);
        return new Promise<boolean>((resolve, reject) => {
            const onAbort = () => resolve(false);
            signal.addEventListener("abort", onAbort, { once: true });
            let confirmation: Promise<boolean>;
            try {
                confirmation = extensionContext.ui.confirm(
                    "Send review to Lead?",
                    "Send this Verifier review report to the Lead?",
                    { signal },
                );
            } catch (error) {
                signal.removeEventListener("abort", onAbort);
                reject(error);
                return;
            }
            Promise.resolve(confirmation).then(
                (confirmed) => {
                    signal.removeEventListener("abort", onAbort);
                    resolve(confirmed);
                },
                (error) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(error);
                },
            );
        });
    }

    async function runLeadVerifierReviewPass(
        extensionContext: ExtensionContext,
        reviewContext: { userRequest: string; leadResponse: string },
    ): Promise<void> {
        const reviewAbortController = new AbortController();
        let resolveReviewCompletion: (() => void) | undefined;
        const reviewCompletion = new Promise<void>((resolve) => {
            resolveReviewCompletion = resolve;
        });
        activeReviewAbortController = reviewAbortController;
        activeReviewCompletion = reviewCompletion;
        reviewInFlight = true;
        awaitingLeadResponseForReviewHandoff = false;
        try {
            setStatus(extensionContext, "coo: Lead-Verifier reviewing...");
            const activeOverrides = getCurrentVerifierOverrides();
            const modelSelection = {
                model: extensionContext.model
                    ? { provider: extensionContext.model.provider, id: extensionContext.model.id }
                    : undefined,
                thinkingLevel: extensionContext.thinkingLevel,
                overrides: activeOverrides,
            };
            let report: string;
            try {
                report = await leadVerifierSessionStore.runReview({
                    modelSelection,
                    userRequest: reviewContext.userRequest,
                    leadResponse: reviewContext.leadResponse,
                    createAgent: async () => {
                        const agentHost = await createPiHost(extensionContext, undefined, activeOverrides);
                        return agentHost.createLeadVerifier({
                            onToolStart: (toolName) => {
                                setStatus(extensionContext, `coo: Lead-Verifier: ${toolName}`);
                            },
                            onActivity: (message) => {
                                if (extensionContext.mode === "print") writeHeadlessActivity(message);
                            },
                        });
                    },
                    signal: reviewAbortController.signal,
                });
            } catch (error) {
                if (!reviewAbortController.signal.aborted) {
                    awaitingLeadResponseForReviewHandoff = false;
                    clearLeadVerifierAfterReview = true;
                    reportLeadVerifierError(extensionContext, error);
                }
                return;
            }
            if (reviewAbortController.signal.aborted) return;
            displayLeadVerifierReview(extensionContext, report);
            if (!extensionContext.hasUI) {
                writeHeadlessActivity(
                    "No UI is available to confirm sending the Verifier review report to the Lead.",
                );
                return;
            }
            const confirmed = await confirmLeadVerifierReport(extensionContext, reviewAbortController.signal);
            if (!confirmed || reviewAbortController.signal.aborted) {
                awaitingLeadResponseForReviewHandoff = false;
                return;
            }
            awaitingLeadResponseForReviewHandoff = true;
            extensionApi.sendUserMessage(formatLeadVerifierHandoffMessage(report));
        } catch (error) {
            if (!reviewAbortController.signal.aborted) {
                awaitingLeadResponseForReviewHandoff = false;
                clearLeadVerifierAfterReview = true;
                reportLeadVerifierError(extensionContext, error);
            }
        } finally {
            try {
                if (activeReviewAbortController === reviewAbortController) {
                    activeReviewAbortController = null;
                }
                if (clearLeadVerifierAfterReview || reviewAbortController.signal.aborted) {
                    clearLeadVerifierAfterReview = false;
                    leadVerifierSessionStore.clearRetainedSession();
                }
                setIdleStatus(extensionContext);
            } finally {
                if (activeReviewCompletion === reviewCompletion) {
                    activeReviewCompletion = null;
                }
                reviewInFlight = false;
                resolveReviewCompletion?.();
            }
        }
    }

    function createDelegationCallbacks(
        extensionContext: ExtensionContext,
        statusPrefix: string,
        onUpdate: AgentToolUpdateCallback<unknown> | undefined,
    ) {
        const activityLines: string[] = [];
        const onStatus = (message: string) => {
            setStatus(extensionContext, `${statusPrefix}: ${message}`);
        };
        const onActivity = (message: string) => {
            const trimmedMessage = message.trim();
            if (!trimmedMessage) return;
            if (extensionContext.mode === "print") writeHeadlessActivity(trimmedMessage);
            if (!onUpdate) return;
            activityLines.push(trimmedMessage);
            onUpdate({
                content: [{ type: "text", text: activityLines.join("\n") }],
                details: undefined,
            });
        };
        return { onStatus, onActivity };
    }

    function resolveCurrentEffectiveVerifierModel(
        extensionContext: ExtensionContext,
        modelRuntime: ModelRuntime,
    ): ExtensionContext["model"] {
        const activeOverrides = getCurrentVerifierOverrides();
        if (!activeOverrides.modelPattern) return extensionContext.model;
        try {
            return resolveVerifierModelSelection({
                defaultModel: extensionContext.model,
                defaultThinkingLevel: extensionContext.thinkingLevel,
                modelRuntime,
                overrides: { modelPattern: activeOverrides.modelPattern },
            }).model;
        } catch {
            return extensionContext.model;
        }
    }

    async function selectVerifierModelInUi(
        commandContext: ExtensionCommandContext,
        modelRuntime: ModelRuntime,
        currentModel: ExtensionContext["model"],
        initialSearchInput?: string,
    ): Promise<
        | { kind: "selected"; model: NonNullable<ExtensionContext["model"]> }
        | { kind: "reset" }
        | { kind: "cancelled" }
    > {
        if (commandContext.mode === "tui") {
            const selected = await commandContext.ui.custom<ExtensionContext["model"]>(
                (tui, _theme, _keybindings, done) =>
                    new ModelSelectorComponent(
                        tui,
                        currentModel,
                        modelRuntime,
                        commandContext.scopedModels,
                        (model) => done(model),
                        () => done(undefined),
                        initialSearchInput,
                    ),
            );
            return selected ? { kind: "selected", model: selected } : { kind: "cancelled" };
        }

        const availableModels = modelRuntime.getAvailableSnapshot();
        const activeOverrides = getCurrentVerifierOverrides();
        const inheritOption = `${activeOverrides.modelPattern ? "  " : "✓ "}inherit · Match Lead model`;
        const modelEntries = availableModels.map((model) => {
            const isCurrent =
                Boolean(activeOverrides.modelPattern) &&
                currentModel?.provider === model.provider &&
                currentModel.id === model.id;
            return {
                label: `${isCurrent ? "✓ " : "  "}${model.provider}/${model.id}`,
                model,
            };
        });
        const choice = await commandContext.ui.select("Verifier model", [
            inheritOption,
            ...modelEntries.map((entry) => entry.label),
        ]);
        if (!choice) return { kind: "cancelled" };
        if (choice === inheritOption) return { kind: "reset" };
        const matched = modelEntries.find((entry) => entry.label === choice);
        return matched ? { kind: "selected", model: matched.model } : { kind: "cancelled" };
    }

    async function applySelectedVerifierModel(
        commandContext: ExtensionCommandContext,
        modelRuntime: ModelRuntime,
        selectedModel: NonNullable<ExtensionContext["model"]>,
        parsedThinkingLevel?: ThinkingLevel,
    ): Promise<void> {
        const auth = await modelRuntime.getAuth(selectedModel);
        if (!auth) {
            commandContext.ui.notify(
                `Verifier model "${selectedModel.provider}/${selectedModel.id}" cannot run because provider "${selectedModel.provider}" is not configured.`,
                "error",
            );
            return;
        }
        const canonicalModel = `${selectedModel.provider}/${selectedModel.id}`;
        const patch: SessionVerifierOverrides = parsedThinkingLevel
            ? { modelPattern: canonicalModel, thinkingLevel: parsedThinkingLevel }
            : { modelPattern: canonicalModel };
        persistVerifierOverrides(patch, commandContext);
        commandContext.ui.notify(
            parsedThinkingLevel
                ? `Verifier model set to ${canonicalModel} (thinking: ${parsedThinkingLevel}).`
                : `Verifier model set to ${canonicalModel}.`,
            "info",
        );
    }

    extensionApi.registerFlag(VERIFIER_MODEL_FLAG, {
        type: "string",
        description: "Override the model used by the coo Verifier (for example provider/model or provider/model:thinking).",
    });
    extensionApi.registerFlag(VERIFIER_THINKING_FLAG, {
        type: "string",
        description: "Override the thinking level used by the coo Verifier (off, minimal, low, medium, high, xhigh, max).",
    });

    extensionApi.registerCommand(VERIFIER_MODEL_COMMAND, {
        description: "Select or reset the model used by the coo Verifier",
        getArgumentCompletions: (prefix) => {
            const normalized = prefix.trim().toLowerCase();
            const items = [
                { value: "reset", label: "reset", description: "Inherit the Lead model" },
                { value: "inherit", label: "inherit", description: "Inherit the Lead model" },
            ];
            const filtered = normalized ? items.filter((item) => item.value.startsWith(normalized)) : items;
            return filtered.length > 0 ? filtered : null;
        },
        handler: async (args, commandContext) => {
            if (delegationInFlight) {
                commandContext.ui.notify("Cannot change Verifier settings while a delegation is running.", "warning");
                return;
            }
            if (reviewInFlight) {
                commandContext.ui.notify("Cannot change Verifier settings while a review is running.", "warning");
                return;
            }
            const trimmedArgs = args.trim();
            if (trimmedArgs && isResetKeyword(trimmedArgs)) {
                persistVerifierOverrides({ modelPattern: null }, commandContext);
                commandContext.ui.notify("Verifier model reset to inherit Lead model.", "info");
                return;
            }

            const activeOverrides = getCurrentVerifierOverrides();
            if (!trimmedArgs && !commandContext.hasUI) {
                commandContext.ui.notify(
                    activeOverrides.modelPattern
                        ? `Verifier model: ${activeOverrides.modelPattern}`
                        : "Verifier model inherits Lead model.",
                    "info",
                );
                return;
            }

            const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
            const currentModel = resolveCurrentEffectiveVerifierModel(commandContext, modelRuntime);

            if (!trimmedArgs) {
                const pick = await selectVerifierModelInUi(commandContext, modelRuntime, currentModel);
                if (pick.kind === "reset") {
                    persistVerifierOverrides({ modelPattern: null }, commandContext);
                    commandContext.ui.notify("Verifier model reset to inherit Lead model.", "info");
                } else if (pick.kind === "selected") {
                    await applySelectedVerifierModel(commandContext, modelRuntime, pick.model);
                }
                return;
            }

            try {
                const selection = resolveVerifierModelSelection({
                    defaultModel: commandContext.model,
                    defaultThinkingLevel: commandContext.thinkingLevel,
                    modelRuntime,
                    overrides: { modelPattern: trimmedArgs },
                });
                if (!selection.model) {
                    commandContext.ui.notify(`Verifier model "${trimmedArgs}" could not be resolved.`, "error");
                    return;
                }
                for (const warning of selection.warnings) {
                    commandContext.ui.notify(`Verifier model override: ${warning}`, "warning");
                }
                await applySelectedVerifierModel(
                    commandContext,
                    modelRuntime,
                    selection.model,
                    selection.parsedThinkingLevel,
                );
            } catch (error) {
                if (commandContext.mode === "tui") {
                    const pick = await selectVerifierModelInUi(commandContext, modelRuntime, currentModel, trimmedArgs);
                    if (pick.kind === "selected") {
                        await applySelectedVerifierModel(commandContext, modelRuntime, pick.model);
                    }
                    return;
                }
                commandContext.ui.notify(errorText(error), "error");
            }
        },
    });

    extensionApi.registerCommand(VERIFIER_THINKING_COMMAND, {
        description: "Select or reset the thinking level used by the coo Verifier",
        getArgumentCompletions: (prefix) => {
            const normalized = prefix.trim().toLowerCase();
            const values = ["inherit", "reset", ...VALID_THINKING_LEVELS];
            const filtered = normalized ? values.filter((value) => value.startsWith(normalized)) : values;
            return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
        },
        handler: async (args, commandContext) => {
            if (delegationInFlight) {
                commandContext.ui.notify("Cannot change Verifier settings while a delegation is running.", "warning");
                return;
            }
            if (reviewInFlight) {
                commandContext.ui.notify("Cannot change Verifier settings while a review is running.", "warning");
                return;
            }
            const trimmedArgs = args.trim();
            if (trimmedArgs) {
                if (isResetKeyword(trimmedArgs)) {
                    persistVerifierOverrides({ thinkingLevel: null }, commandContext);
                    commandContext.ui.notify("Verifier thinking level reset to inherit Lead thinking level.", "info");
                    return;
                }
                const parsed = parseThinkingLevel(trimmedArgs);
                if (!parsed) {
                    commandContext.ui.notify(
                        `Invalid Verifier thinking level "${trimmedArgs}". Expected one of: inherit, ${VALID_THINKING_LEVELS.join(", ")}.`,
                        "error",
                    );
                    return;
                }
                persistVerifierOverrides({ thinkingLevel: parsed }, commandContext);
                commandContext.ui.notify(`Verifier thinking level set to ${parsed}.`, "info");
                return;
            }

            const activeOverrides = getCurrentVerifierOverrides();
            if (!commandContext.hasUI) {
                commandContext.ui.notify(
                    activeOverrides.thinkingLevel
                        ? `Verifier thinking level: ${activeOverrides.thinkingLevel}`
                        : "Verifier thinking level inherits Lead thinking level.",
                    "info",
                );
                return;
            }

            const options = buildThinkingSelectOptions(activeOverrides.thinkingLevel, commandContext.thinkingLevel);
            const choice = await commandContext.ui.select(
                "Verifier thinking level",
                options.map((option) => option.optionLabel),
            );
            if (!choice) return;
            const matched = options.find((option) => option.optionLabel === choice);
            if (!matched) return;
            if (matched.value === null) {
                persistVerifierOverrides({ thinkingLevel: null }, commandContext);
                commandContext.ui.notify("Verifier thinking level reset to inherit Lead thinking level.", "info");
                return;
            }
            persistVerifierOverrides({ thinkingLevel: matched.value }, commandContext);
            commandContext.ui.notify(`Verifier thinking level set to ${matched.value}.`, "info");
        },
    });

    extensionApi.registerCommand(LEAD_VERIFIER_REVIEW_COMMAND, {
        description: "Run one Lead-Verifier review of the latest Lead response",
        handler: async (args, commandContext) => {
            const trimmedArgs = args.trim();
            if (trimmedArgs) {
                commandContext.ui.notify("/coo-review does not take arguments.", "warning");
                return;
            }
            if (delegationInFlight) {
                commandContext.ui.notify("Cannot run a Lead-Verifier review while a delegation is running.", "warning");
                return;
            }
            if (reviewInFlight) {
                commandContext.ui.notify("A Lead-Verifier review is already running.", "warning");
                return;
            }
            if (!commandContext.isIdle()) {
                commandContext.ui.notify("Cannot run a Lead-Verifier review while the Lead is running.", "warning");
                return;
            }
            const reviewContext = extractLeadReviewContext(commandContext.sessionManager.getBranch());
            if (reviewContext.kind === "missing_user_request") {
                commandContext.ui.notify("No user request found in this session yet.", "warning");
                return;
            }
            if (reviewContext.kind === "missing_lead_response") {
                commandContext.ui.notify("No Lead response found after the latest user request.", "warning");
                return;
            }
            await runLeadVerifierReviewPass(commandContext, reviewContext);
        },
    });

    extensionApi.registerTool({
        name: "coo_delegate",
        label: "Delegate Task",
        description:
            "Delegate a state-changing task or follow-up and run a Verifier pass. The first call starts a Worker; later calls before you reply to the user reuse it. After you reply, the next call starts a fresh Worker. The Verifier sees only this brief, not earlier briefs.",
        promptSnippet: "Delegate a state-changing task or follow-up to the Worker",
        executionMode: "sequential",
        reachesTools: () => "all",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                task: Type.String({
                    description: "Task or follow-up brief for the Worker.",
                }),
            },
            { additionalProperties: false },
        ),
        renderResult: renderCooToolResult,
        async execute(_toolCallId, parameters, signal, onUpdate, extensionToolContext) {
            if (!parameters.task.trim()) {
                throw new Error("Task brief must not be empty.");
            }
            if (delegationInFlight) {
                throw new Error("A delegation is already running; run one task at a time.");
            }
            delegationInFlight = true;
            const existingDelegation = activeDelegation;
            let delegationToolContextHandle: ToolContextHandle | undefined;
            try {
                let outcome: DelegationOutcome;
                if (existingDelegation) {
                    delegationToolContextHandle = existingDelegation.toolContextHandle;
                    existingDelegation.toolContextHandle.current = extensionToolContext;
                    const { onStatus, onActivity } = createDelegationCallbacks(
                        extensionToolContext,
                        `coo (followup ${existingDelegation.taskSession.followupCount + 1})`,
                        onUpdate,
                    );
                    outcome = await followupTaskSession(
                        existingDelegation.taskSession,
                        parameters.task,
                        signal,
                        onStatus,
                        onActivity,
                    );
                } else {
                    clearActiveDelegation(extensionToolContext);
                    const toolContextHandle: ToolContextHandle = {
                        current: extensionToolContext,
                    };
                    delegationToolContextHandle = toolContextHandle;
                    const { onStatus, onActivity } = createDelegationCallbacks(extensionToolContext, "coo", onUpdate);
                    const agentHost = await createPiHost(
                        extensionToolContext,
                        {
                            getActiveTools: () => extensionApi.getActiveTools(),
                            getAllTools: () => extensionApi.getAllTools(),
                            getActiveToolContext: () => toolContextHandle.current,
                        },
                        getCurrentVerifierOverrides(),
                    );
                    const { taskSession, outcome: newOutcome } = await startNewTaskSession(
                        agentHost,
                        {
                            task: parameters.task,
                        },
                        signal,
                        onStatus,
                        onActivity,
                    );
                    activeDelegation = { taskSession, toolContextHandle };
                    outcome = newOutcome;
                }
                reportDelegationFailure(extensionToolContext, outcome);
                setOutcomeStatus(extensionToolContext, outcome);
                return {
                    content: [{ type: "text", text: formatOutcomeForLead(outcome) }],
                    details: toToolDetails(outcome),
                };
            } catch (error) {
                clearActiveDelegation(extensionToolContext);
                throw new Error(`coo_delegate failed: ${errorText(error)}`, { cause: error });
            } finally {
                if (delegationToolContextHandle) delegationToolContextHandle.current = undefined;
                delegationInFlight = false;
            }
        },
    });

    extensionApi.on("session_start", async (_event, extensionContext) => {
        clearActiveDelegation();
        await resetLeadVerifierReviewState();
        sessionVerifierOverrides = readSessionVerifierOverrides(extensionContext.sessionManager.getBranch());
        const activeTools = new Set(extensionApi.getActiveTools().filter((name) => !LEAD_DENY_TOOLS.has(name)));
        const availableTools = new Set(extensionApi.getAllTools().map((tool) => tool.name));
        if (availableTools.has("coo_delegate")) activeTools.add("coo_delegate");
        extensionApi.setActiveTools([...activeTools]);
        setIdleStatus(extensionContext);
    });

    extensionApi.on("before_agent_start", async (event) => {
        event.systemPromptOptions.sections.coo_lead = LEAD_SYSTEM_SECTION;
        if (!reviewInFlight) return;
        const isCooReviewHandoff =
            awaitingLeadResponseForReviewHandoff &&
            event.messageType === "user" &&
            isLeadVerifierHandoffText(event.prompt);
        if (!isCooReviewHandoff) await resetLeadVerifierReviewState();
    });

    extensionApi.on("agent_settled", async (event, extensionContext) => {
        clearActiveDelegation();
        const shouldRunAutomaticReview = awaitingLeadResponseForReviewHandoff;
        awaitingLeadResponseForReviewHandoff = false;
        if (!shouldRunAutomaticReview || event.aborted) {
            setIdleStatus(extensionContext);
            return;
        }
        if (delegationInFlight || reviewInFlight) {
            setIdleStatus(extensionContext);
            return;
        }
        const reviewContext = extractLeadReviewContext(extensionContext.sessionManager.getBranch());
        if (reviewContext.kind !== "found") {
            resetLeadVerifierReviewState();
            reportLeadVerifierWarning(
                extensionContext,
                reviewContext.kind === "missing_user_request"
                    ? "Automatic Lead-Verifier review skipped: no user request found in this session."
                    : "Automatic Lead-Verifier review skipped: no Lead response found after the latest user request.",
            );
            setIdleStatus(extensionContext);
            return;
        }
        void runLeadVerifierReviewPass(extensionContext, reviewContext);
    });

    extensionApi.on("session_tree", async (_event, extensionContext) => {
        clearActiveDelegation();
        await resetLeadVerifierReviewState();
        sessionVerifierOverrides = readSessionVerifierOverrides(extensionContext.sessionManager.getBranch());
        setIdleStatus(extensionContext);
    });

    extensionApi.on("session_shutdown", async () => {
        clearActiveDelegation();
        await resetLeadVerifierReviewState();
    });

    extensionApi.on("input", async (event) => {
        const isCooReviewHandoff =
            awaitingLeadResponseForReviewHandoff &&
            event.source === "extension" &&
            isLeadVerifierHandoffText(event.text);
        if (isCooReviewHandoff) return;
        await resetLeadVerifierReviewState();
    });
}
