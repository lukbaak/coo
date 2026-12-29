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
    type SessionEntry,
    type Theme,
    type ToolDefinition,
    type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DelegationActionJournalStore } from "./action-journal.ts";
import {
    extractResponseReviewContext,
    formatResponseReviewerHandoffMessage,
    formatResponseReviewerReportEntryForUser,
    formatResponseReviewerReportForUser,
    normalizeResponseReviewerUserComment,
    parseResponseReviewerReportEntryValue,
    RESPONSE_REVIEWER_HANDOFF_MESSAGE_TYPE,
    RESPONSE_REVIEWER_REPORT_ENTRY_TYPE,
    ResponseReviewerSessionStore,
    withResponseReviewerTranscriptFile,
    type ResponseReviewerReportEntryData,
    type ResponseReviewerReportEntryValue,
} from "./response-reviewer.ts";
import {
    createResponseReviewerReportDialog,
    type ResponseReviewerReportDialogResult,
} from "./response-reviewer-report-dialog.ts";
import {
    followupTaskSession,
    startNewTaskSession,
    type ActiveTaskSession,
    type DelegationOutcome,
} from "./orchestrator.ts";
import { createPiHost, resolveReviewerModelSelection } from "./pi-host.ts";
import { LEAD_SYSTEM_SECTION } from "./prompts.ts";
import { formatOutcomeForLead, toToolDetails } from "./report.ts";
import {
    formatIdleLeadStatus,
    isResetKeyword,
    mergeSessionReviewerOverrides,
    parseThinkingLevel,
    readSessionReviewerOverrides,
    resolveEffectiveReviewerOverrides,
    VALID_THINKING_LEVELS,
    REVIEWER_MODEL_FLAG,
    REVIEWER_OVERRIDE_ENTRY_TYPE,
    REVIEWER_THINKING_FLAG,
    type SessionReviewerOverrides,
    type ThinkingLevel,
    type ReviewerModelOverrides,
} from "./reviewer-overrides.ts";

const LEAD_DENY_TOOLS = new Set(["powershell", "submit_verdict"]);
const RESULT_PREVIEW_LINES = 10;
const REVIEWER_MODEL_COMMAND = "coo-reviewer-model";
const REVIEWER_THINKING_COMMAND = "coo-reviewer-thinking";
const RESPONSE_REVIEW_COMMAND = "coo-review";
const RESPONSE_REVIEWER_PROGRESS_WIDGET_KEY = "coo-response-reviewer-progress";
const RESPONSE_REVIEWER_REPORT_WIDGET_KEY = "coo-response-reviewer-report";
const RESPONSE_REVIEWER_PROGRESS_WIDGET_MAX_LINES = 8;

export function resolveReviewerOverrides(
    getFlagValue: (name: string) => boolean | string | undefined,
    env: Readonly<Record<string, string | undefined>> = process.env,
    sessionOverrides: SessionReviewerOverrides = {},
): ReviewerModelOverrides {
    return resolveEffectiveReviewerOverrides(getFlagValue, sessionOverrides, env);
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
    if (outcome.status !== "worker_error" && outcome.status !== "review_error") return;
    const label = outcome.status === "worker_error" ? "Worker failed" : "Reviewer failed";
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
    let clearResponseReviewerAfterReview = false;
    let awaitingLeadResponseForReviewHandoff = false;
    let activeReviewAbortController: AbortController | null = null;
    let activeReviewCompletion: Promise<void> | null = null;
    let sessionReviewerOverrides: SessionReviewerOverrides = {};
    let responseReviewerProgressWidgetContext: ExtensionContext | null = null;
    let responseReviewerProgressStatusLine = "";
    let responseReviewerProgressActivityLines: string[] = [];
    let responseReviewerReportWidgetContext: ExtensionContext | null = null;
    const responseReviewerSessionStore = new ResponseReviewerSessionStore();
    const delegationActionJournalStore = new DelegationActionJournalStore();

    extensionApi.registerEntryRenderer<ResponseReviewerReportEntryValue>(
        RESPONSE_REVIEWER_REPORT_ENTRY_TYPE,
        (entry) => {
            const reportEntryValue = parseResponseReviewerReportEntryValue(entry.data);
            if (!reportEntryValue) return undefined;
            return new UserMessageComponent(
                formatResponseReviewerReportEntryForUser(reportEntryValue),
                getMarkdownTheme(),
                1,
            );
        },
    );

    function getCurrentReviewerOverrides(): ReviewerModelOverrides {
        return resolveReviewerOverrides((name) => extensionApi.getFlag(name), process.env, sessionReviewerOverrides);
    }

    function setStatus(extensionContext: ExtensionContext, text: string | undefined): void {
        if (extensionContext.hasUI) extensionContext.ui.setStatus("coo", text);
    }

    function setIdleStatus(extensionContext: ExtensionContext): void {
        setStatus(extensionContext, formatIdleLeadStatus(getCurrentReviewerOverrides()));
    }

    function activeReviewerWorkKind(): "delegation" | "review" | null {
        if (delegationInFlight) return "delegation";
        if (reviewInFlight) return "review";
        return null;
    }

    function persistReviewerOverrides(
        patch: SessionReviewerOverrides,
        extensionContext: ExtensionContext,
    ): void {
        sessionReviewerOverrides = mergeSessionReviewerOverrides(sessionReviewerOverrides, patch);
        extensionApi.appendEntry(REVIEWER_OVERRIDE_ENTRY_TYPE, patch);
        if (!activeReviewerWorkKind() && extensionContext.isIdle()) setIdleStatus(extensionContext);
    }

    function notifyReviewerOverrideChange(
        extensionContext: ExtensionContext,
        message: string,
    ): void {
        const activeWorkKind = activeReviewerWorkKind();
        extensionContext.ui.notify(
            activeWorkKind
                ? `${message} The active ${activeWorkKind} keeps the settings it started with; the change applies to subsequent Reviewer runs.`
                : message,
            "info",
        );
    }

    function setOutcomeStatus(extensionContext: ExtensionContext, outcome: DelegationOutcome): void {
        if (outcome.status === "worker_error") setStatus(extensionContext, "coo: worker failed — awaiting Lead");
        else if (outcome.status === "review_error") setStatus(extensionContext, "coo: reviewer failed — awaiting Lead");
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

    function clearResponseReviewerSessionNow(): void {
        clearResponseReviewerAfterReview = false;
        responseReviewerSessionStore.clearRetainedSession();
    }

    function splitActivityLines(message: string): string[] {
        return message
            .split(/\r?\n/)
            .map((line) => line.trimEnd())
            .filter((line) => line.trim().length > 0);
    }

    function renderResponseReviewerProgressWidget(extensionContext: ExtensionContext): void {
        const recentActivityLines = responseReviewerProgressActivityLines.slice(
            -(RESPONSE_REVIEWER_PROGRESS_WIDGET_MAX_LINES - 1),
        );
        const widgetLines = [responseReviewerProgressStatusLine, ...recentActivityLines].filter(
            (line) => line.length > 0,
        );
        extensionContext.ui.setWidget(RESPONSE_REVIEWER_PROGRESS_WIDGET_KEY, widgetLines, {
            placement: "aboveEditor",
        });
    }

    function startResponseReviewerProgressWidget(extensionContext: ExtensionContext): void {
        responseReviewerProgressStatusLine = "Response Reviewer: reviewing...";
        responseReviewerProgressActivityLines = [];
        if (!extensionContext.hasUI) {
            responseReviewerProgressWidgetContext = null;
            return;
        }
        responseReviewerProgressWidgetContext = extensionContext;
        renderResponseReviewerProgressWidget(extensionContext);
    }

    function updateResponseReviewerProgressStatus(statusLine: string): void {
        const extensionContext = responseReviewerProgressWidgetContext;
        if (!extensionContext) return;
        responseReviewerProgressStatusLine = statusLine;
        renderResponseReviewerProgressWidget(extensionContext);
    }

    function appendResponseReviewerProgressActivity(message: string): void {
        const extensionContext = responseReviewerProgressWidgetContext;
        if (!extensionContext) return;
        const newActivityLines = splitActivityLines(message);
        if (newActivityLines.length === 0) return;
        const maximumActivityLines = RESPONSE_REVIEWER_PROGRESS_WIDGET_MAX_LINES - 1;
        responseReviewerProgressActivityLines = [
            ...responseReviewerProgressActivityLines,
            ...newActivityLines,
        ].slice(-maximumActivityLines);
        renderResponseReviewerProgressWidget(extensionContext);
    }

    function clearResponseReviewerProgressWidget(): void {
        const extensionContext = responseReviewerProgressWidgetContext;
        responseReviewerProgressWidgetContext = null;
        responseReviewerProgressStatusLine = "";
        responseReviewerProgressActivityLines = [];
        if (!extensionContext) return;
        try {
            extensionContext.ui.setWidget(RESPONSE_REVIEWER_PROGRESS_WIDGET_KEY, undefined);
        } catch {
        }
    }

    function showResponseReviewerReportWidget(extensionContext: ExtensionContext, report: string): void {
        if (!extensionContext.hasUI) return;
        responseReviewerReportWidgetContext = extensionContext;
        extensionContext.ui.setWidget(
            RESPONSE_REVIEWER_REPORT_WIDGET_KEY,
            formatResponseReviewerReportForUser(report).split("\n"),
            { placement: "aboveEditor" },
        );
    }

    function clearResponseReviewerReportWidget(): void {
        const extensionContext = responseReviewerReportWidgetContext;
        responseReviewerReportWidgetContext = null;
        if (!extensionContext) return;
        try {
            extensionContext.ui.setWidget(RESPONSE_REVIEWER_REPORT_WIDGET_KEY, undefined);
        } catch {
        }
    }

    function clearResponseReviewerWidgets(): void {
        clearResponseReviewerProgressWidget();
        clearResponseReviewerReportWidget();
    }

    function resetResponseReviewState(): Promise<void> | undefined {
        awaitingLeadResponseForReviewHandoff = false;
        clearResponseReviewerWidgets();
        if (!reviewInFlight) {
            clearResponseReviewerSessionNow();
            return undefined;
        }
        clearResponseReviewerAfterReview = true;
        activeReviewAbortController?.abort();
        return activeReviewCompletion ?? undefined;
    }

    function reportResponseReviewError(extensionContext: ExtensionContext, error: unknown): void {
        const detail = errorText(error);
        if (extensionContext.hasUI) extensionContext.ui.notify(`Response review failed: ${detail}`, "error");
        else console.error(`[coo] Response review failed: ${detail}`);
    }

    function reportResponseReviewWarning(extensionContext: ExtensionContext, message: string): void {
        if (extensionContext.hasUI) extensionContext.ui.notify(message, "warning");
        else writeHeadlessActivity(message);
    }

    function displayResponseReview(extensionContext: ExtensionContext, report: string): void {
        if (extensionContext.hasUI) {
            showResponseReviewerReportWidget(extensionContext, report);
            return;
        }
        writeHeadlessActivity(formatResponseReviewerReportForUser(report));
    }

    async function confirmResponseReviewerReportInTui(
        extensionContext: ExtensionContext,
        report: string,
        signal: AbortSignal,
    ): Promise<ResponseReviewerReportDialogResult> {
        if (signal.aborted) return { confirmed: false };
        const confirmation = extensionContext.ui.custom<ResponseReviewerReportDialogResult>(
            (tui, theme, keybindings, done) =>
                createResponseReviewerReportDialog({
                    report,
                    tui,
                    theme,
                    keybindings,
                    signal,
                    done,
                }),
            {
                overlay: true,
                overlayOptions: {
                    width: "100%",
                    maxHeight: "100%",
                    margin: 0,
                    anchor: "top-left",
                },
            },
        );
        return (await confirmation) ?? { confirmed: false };
    }

    function waitForUiDialogWithAbort<T>(
        signal: AbortSignal,
        abortedValue: T,
        showDialog: () => Promise<T>,
    ): Promise<T> {
        if (signal.aborted) return Promise.resolve(abortedValue);
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => resolve(abortedValue);
            signal.addEventListener("abort", onAbort, { once: true });
            let dialog: Promise<T>;
            try {
                dialog = showDialog();
            } catch (error) {
                signal.removeEventListener("abort", onAbort);
                reject(error);
                return;
            }
            Promise.resolve(dialog).then(
                (value) => {
                    signal.removeEventListener("abort", onAbort);
                    resolve(value);
                },
                (error) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(error);
                },
            );
        });
    }

    function confirmResponseReviewerReport(
        extensionContext: ExtensionContext,
        signal: AbortSignal,
    ): Promise<boolean> {
        return waitForUiDialogWithAbort(signal, false, () =>
            extensionContext.ui.confirm("Send Reviewer report to Lead?", "", { signal }),
        );
    }

    function promptResponseReviewerUserComment(
        extensionContext: ExtensionContext,
        signal: AbortSignal,
    ): Promise<string | undefined> {
        return waitForUiDialogWithAbort(signal, undefined, () =>
            extensionContext.ui.input(
                "Optional one-line comment for the Lead (empty sends without a comment)",
                "One-line comment for the Lead on how to interpret this report",
                { signal },
            ),
        );
    }

    async function confirmResponseReviewerReportInUi(
        extensionContext: ExtensionContext,
        report: string,
        signal: AbortSignal,
    ): Promise<ResponseReviewerReportDialogResult> {
        if (extensionContext.mode === "tui" && typeof extensionContext.ui.custom === "function") {
            return confirmResponseReviewerReportInTui(extensionContext, report, signal);
        }
        displayResponseReview(extensionContext, report);
        const confirmed = await confirmResponseReviewerReport(extensionContext, signal);
        if (!confirmed || signal.aborted) return { confirmed: false };
        const userComment = await promptResponseReviewerUserComment(extensionContext, signal);
        if (userComment === undefined) return { confirmed: false };
        return { confirmed: true, userComment };
    }

    async function runResponseReviewPass(
        extensionContext: ExtensionContext,
        reviewContext: { userRequest: string; leadResponse: string },
        branchEntries: readonly SessionEntry[],
        reviewInstructions?: string,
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
            setStatus(extensionContext, "coo: Response Reviewer reviewing...");
            startResponseReviewerProgressWidget(extensionContext);
            const activeOverrides = getCurrentReviewerOverrides();
            const modelSelection = {
                model: extensionContext.model
                    ? { provider: extensionContext.model.provider, id: extensionContext.model.id }
                    : undefined,
                thinkingLevel: extensionContext.thinkingLevel,
                overrides: activeOverrides,
            };
            let report: string;
            try {
                report = await withResponseReviewerTranscriptFile(
                    extensionContext.cwd,
                    branchEntries,
                    (transcriptPath) =>
                        responseReviewerSessionStore.runReview({
                            modelSelection,
                            userRequest: reviewContext.userRequest,
                            leadResponse: reviewContext.leadResponse,
                            transcriptPath,
                            reviewInstructions,
                            createAgent: async () => {
                                const agentHost = await createPiHost(extensionContext, undefined, activeOverrides);
                                return agentHost.createResponseReviewer({
                                    onToolStart: (toolName) => {
                                        setStatus(extensionContext, `coo: Response Reviewer: ${toolName}`);
                                        updateResponseReviewerProgressStatus(`Response Reviewer: ${toolName}`);
                                    },
                                    onActivity: (message) => {
                                        if (extensionContext.mode === "print") writeHeadlessActivity(message);
                                        appendResponseReviewerProgressActivity(message);
                                    },
                                });
                            },
                            signal: reviewAbortController.signal,
                        }),
                );
            } catch (error) {
                clearResponseReviewerProgressWidget();
                if (!reviewAbortController.signal.aborted) {
                    awaitingLeadResponseForReviewHandoff = false;
                    clearResponseReviewerAfterReview = true;
                    reportResponseReviewError(extensionContext, error);
                }
                return;
            }
            clearResponseReviewerProgressWidget();
            if (reviewAbortController.signal.aborted) return;
            if (!extensionContext.hasUI) {
                displayResponseReview(extensionContext, report);
                writeHeadlessActivity(
                    "No UI is available to confirm sending the Reviewer report to the Lead.",
                );
                awaitingLeadResponseForReviewHandoff = false;
                clearResponseReviewerAfterReview = true;
                return;
            }
            const confirmation = await confirmResponseReviewerReportInUi(
                extensionContext,
                report,
                reviewAbortController.signal,
            );
            clearResponseReviewerReportWidget();
            if (!confirmation.confirmed || reviewAbortController.signal.aborted) {
                awaitingLeadResponseForReviewHandoff = false;
                clearResponseReviewerAfterReview = true;
                return;
            }
            const userComment = normalizeResponseReviewerUserComment(confirmation.userComment);
            const reportEntryData: ResponseReviewerReportEntryData = userComment
                ? { report, userComment }
                : { report };
            extensionApi.appendEntry<ResponseReviewerReportEntryValue>(
                RESPONSE_REVIEWER_REPORT_ENTRY_TYPE,
                reportEntryData,
            );
            awaitingLeadResponseForReviewHandoff = true;
            extensionApi.sendMessage(
                {
                    customType: RESPONSE_REVIEWER_HANDOFF_MESSAGE_TYPE,
                    content: formatResponseReviewerHandoffMessage(report, userComment),
                    display: false,
                },
                { triggerTurn: true },
            );
        } catch (error) {
            if (!reviewAbortController.signal.aborted) {
                awaitingLeadResponseForReviewHandoff = false;
                clearResponseReviewerAfterReview = true;
                reportResponseReviewError(extensionContext, error);
            }
        } finally {
            clearResponseReviewerWidgets();
            try {
                if (activeReviewAbortController === reviewAbortController) {
                    activeReviewAbortController = null;
                }
                if (clearResponseReviewerAfterReview || reviewAbortController.signal.aborted) {
                    clearResponseReviewerAfterReview = false;
                    responseReviewerSessionStore.clearRetainedSession();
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

    function createDelegationHostWithCurrentOverrides(
        extensionContext: ExtensionContext,
        toolContextHandle: ToolContextHandle,
    ) {
        return createPiHost(
            extensionContext,
            {
                getActiveTools: () => extensionApi.getActiveTools(),
                getAllTools: () => extensionApi.getAllTools(),
                getActiveToolContext: () => toolContextHandle.current,
            },
            getCurrentReviewerOverrides(),
        );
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

    function resolveCurrentEffectiveReviewerModel(
        extensionContext: ExtensionContext,
        modelRuntime: ModelRuntime,
    ): ExtensionContext["model"] {
        const activeOverrides = getCurrentReviewerOverrides();
        if (!activeOverrides.modelPattern) return extensionContext.model;
        try {
            return resolveReviewerModelSelection({
                defaultModel: extensionContext.model,
                defaultThinkingLevel: extensionContext.thinkingLevel,
                modelRuntime,
                overrides: { modelPattern: activeOverrides.modelPattern },
            }).model;
        } catch {
            return extensionContext.model;
        }
    }

    async function selectReviewerModelInUi(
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
        const activeOverrides = getCurrentReviewerOverrides();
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
        const choice = await commandContext.ui.select("Reviewer model", [
            inheritOption,
            ...modelEntries.map((entry) => entry.label),
        ]);
        if (!choice) return { kind: "cancelled" };
        if (choice === inheritOption) return { kind: "reset" };
        const matched = modelEntries.find((entry) => entry.label === choice);
        return matched ? { kind: "selected", model: matched.model } : { kind: "cancelled" };
    }

    async function applySelectedReviewerModel(
        commandContext: ExtensionCommandContext,
        modelRuntime: ModelRuntime,
        selectedModel: NonNullable<ExtensionContext["model"]>,
        parsedThinkingLevel?: ThinkingLevel,
    ): Promise<void> {
        const auth = await modelRuntime.getAuth(selectedModel);
        if (!auth) {
            commandContext.ui.notify(
                `Reviewer model "${selectedModel.provider}/${selectedModel.id}" cannot run because provider "${selectedModel.provider}" is not configured.`,
                "error",
            );
            return;
        }
        const canonicalModel = `${selectedModel.provider}/${selectedModel.id}`;
        const patch: SessionReviewerOverrides = parsedThinkingLevel
            ? { modelPattern: canonicalModel, thinkingLevel: parsedThinkingLevel }
            : { modelPattern: canonicalModel };
        persistReviewerOverrides(patch, commandContext);
        notifyReviewerOverrideChange(
            commandContext,
            parsedThinkingLevel
                ? `Reviewer model set to ${canonicalModel} (thinking: ${parsedThinkingLevel}).`
                : `Reviewer model set to ${canonicalModel}.`,
        );
    }

    extensionApi.registerFlag(REVIEWER_MODEL_FLAG, {
        type: "string",
        description: "Override the model used by the coo Reviewer (for example provider/model or provider/model:thinking).",
    });
    extensionApi.registerFlag(REVIEWER_THINKING_FLAG, {
        type: "string",
        description: "Override the thinking level used by the coo Reviewer (off, minimal, low, medium, high, xhigh, max).",
    });

    extensionApi.registerCommand(REVIEWER_MODEL_COMMAND, {
        description: "Select or reset the model used by the coo Reviewer",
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
            const trimmedArgs = args.trim();
            if (trimmedArgs && isResetKeyword(trimmedArgs)) {
                persistReviewerOverrides({ modelPattern: null }, commandContext);
                notifyReviewerOverrideChange(commandContext, "Reviewer model reset to inherit Lead model.");
                return;
            }

            const activeOverrides = getCurrentReviewerOverrides();
            if (!trimmedArgs && !commandContext.hasUI) {
                commandContext.ui.notify(
                    activeOverrides.modelPattern
                        ? `Reviewer model: ${activeOverrides.modelPattern}`
                        : "Reviewer model inherits Lead model.",
                    "info",
                );
                return;
            }

            const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
            const currentModel = resolveCurrentEffectiveReviewerModel(commandContext, modelRuntime);

            if (!trimmedArgs) {
                const pick = await selectReviewerModelInUi(commandContext, modelRuntime, currentModel);
                if (pick.kind === "reset") {
                    persistReviewerOverrides({ modelPattern: null }, commandContext);
                    notifyReviewerOverrideChange(commandContext, "Reviewer model reset to inherit Lead model.");
                } else if (pick.kind === "selected") {
                    await applySelectedReviewerModel(commandContext, modelRuntime, pick.model);
                }
                return;
            }

            try {
                const selection = resolveReviewerModelSelection({
                    defaultModel: commandContext.model,
                    defaultThinkingLevel: commandContext.thinkingLevel,
                    modelRuntime,
                    overrides: { modelPattern: trimmedArgs },
                });
                if (!selection.model) {
                    commandContext.ui.notify(`Reviewer model "${trimmedArgs}" could not be resolved.`, "error");
                    return;
                }
                for (const warning of selection.warnings) {
                    commandContext.ui.notify(`Reviewer model override: ${warning}`, "warning");
                }
                await applySelectedReviewerModel(
                    commandContext,
                    modelRuntime,
                    selection.model,
                    selection.parsedThinkingLevel,
                );
            } catch (error) {
                if (commandContext.mode === "tui") {
                    const pick = await selectReviewerModelInUi(commandContext, modelRuntime, currentModel, trimmedArgs);
                    if (pick.kind === "selected") {
                        await applySelectedReviewerModel(commandContext, modelRuntime, pick.model);
                    }
                    return;
                }
                commandContext.ui.notify(errorText(error), "error");
            }
        },
    });

    extensionApi.registerCommand(REVIEWER_THINKING_COMMAND, {
        description: "Select or reset the thinking level used by the coo Reviewer",
        getArgumentCompletions: (prefix) => {
            const normalized = prefix.trim().toLowerCase();
            const values = ["inherit", "reset", ...VALID_THINKING_LEVELS];
            const filtered = normalized ? values.filter((value) => value.startsWith(normalized)) : values;
            return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
        },
        handler: async (args, commandContext) => {
            const trimmedArgs = args.trim();
            if (trimmedArgs) {
                if (isResetKeyword(trimmedArgs)) {
                    persistReviewerOverrides({ thinkingLevel: null }, commandContext);
                    notifyReviewerOverrideChange(
                        commandContext,
                        "Reviewer thinking level reset to inherit Lead thinking level.",
                    );
                    return;
                }
                const parsed = parseThinkingLevel(trimmedArgs);
                if (!parsed) {
                    commandContext.ui.notify(
                        `Invalid Reviewer thinking level "${trimmedArgs}". Expected one of: inherit, ${VALID_THINKING_LEVELS.join(", ")}.`,
                        "error",
                    );
                    return;
                }
                persistReviewerOverrides({ thinkingLevel: parsed }, commandContext);
                notifyReviewerOverrideChange(commandContext, `Reviewer thinking level set to ${parsed}.`);
                return;
            }

            const activeOverrides = getCurrentReviewerOverrides();
            if (!commandContext.hasUI) {
                commandContext.ui.notify(
                    activeOverrides.thinkingLevel
                        ? `Reviewer thinking level: ${activeOverrides.thinkingLevel}`
                        : "Reviewer thinking level inherits Lead thinking level.",
                    "info",
                );
                return;
            }

            const options = buildThinkingSelectOptions(activeOverrides.thinkingLevel, commandContext.thinkingLevel);
            const choice = await commandContext.ui.select(
                "Reviewer thinking level",
                options.map((option) => option.optionLabel),
            );
            if (!choice) return;
            const matched = options.find((option) => option.optionLabel === choice);
            if (!matched) return;
            if (matched.value === null) {
                persistReviewerOverrides({ thinkingLevel: null }, commandContext);
                notifyReviewerOverrideChange(
                    commandContext,
                    "Reviewer thinking level reset to inherit Lead thinking level.",
                );
                return;
            }
            persistReviewerOverrides({ thinkingLevel: matched.value }, commandContext);
            notifyReviewerOverrideChange(commandContext, `Reviewer thinking level set to ${matched.value}.`);
        },
    });

    extensionApi.registerCommand(RESPONSE_REVIEW_COMMAND, {
        description: "Run an independent review of a Lead response with optional instructions",
        handler: async (args, commandContext) => {
            const reviewInstructions = args.trim() || undefined;
            if (delegationInFlight) {
                commandContext.ui.notify("Cannot run a response review while a delegation is running.", "warning");
                return;
            }
            if (reviewInFlight) {
                commandContext.ui.notify("A response review is already running.", "warning");
                return;
            }
            if (!commandContext.isIdle()) {
                commandContext.ui.notify("Cannot run a response review while the Lead is running.", "warning");
                return;
            }
            const branchEntries = commandContext.sessionManager.getBranch();
            const reviewContext = extractResponseReviewContext(branchEntries);
            if (reviewContext.kind === "missing_user_request") {
                commandContext.ui.notify("No user request found in this session yet.", "warning");
                return;
            }
            if (reviewContext.kind === "missing_lead_response") {
                commandContext.ui.notify("No Lead response found after the latest user request.", "warning");
                return;
            }
            if (commandContext.hasUI) {
                void runResponseReviewPass(commandContext, reviewContext, branchEntries, reviewInstructions);
                return;
            }
            await runResponseReviewPass(commandContext, reviewContext, branchEntries, reviewInstructions);
        },
    });

    extensionApi.registerTool({
        name: "coo_delegate",
        label: "Delegate Task",
        description: "Delegate a state-changing task or follow-up through the Worker-Reviewer loop.",
        promptSnippet: "Delegate a state-changing task or follow-up",
        executionMode: "sequential",
        reachesTools: () => "all",
        constrainedSampling: { type: "json_schema", strict: "prefer" },
        parameters: Type.Object(
            {
                task: Type.String({
                    description: "Self-contained task or follow-up brief.",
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
                    const followupAgentHost = await createDelegationHostWithCurrentOverrides(
                        extensionToolContext,
                        existingDelegation.toolContextHandle,
                    );
                    const actionJournalFile = delegationActionJournalStore.reserve(extensionToolContext.cwd);
                    outcome = await followupTaskSession(
                        existingDelegation.taskSession,
                        parameters.task,
                        signal,
                        onStatus,
                        onActivity,
                        {
                            reviewerFactory: (callbacks) => followupAgentHost.createReviewer(callbacks),
                            actionJournalFile,
                        },
                    );
                } else {
                    clearActiveDelegation(extensionToolContext);
                    const toolContextHandle: ToolContextHandle = {
                        current: extensionToolContext,
                    };
                    delegationToolContextHandle = toolContextHandle;
                    const { onStatus, onActivity } = createDelegationCallbacks(extensionToolContext, "coo", onUpdate);
                    const agentHost = await createDelegationHostWithCurrentOverrides(
                        extensionToolContext,
                        toolContextHandle,
                    );
                    const actionJournalFile = delegationActionJournalStore.reserve(extensionToolContext.cwd);
                    const { taskSession, outcome: newOutcome } = await startNewTaskSession(
                        agentHost,
                        {
                            task: parameters.task,
                            actionJournalFile,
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
        await delegationActionJournalStore.clear();
        await resetResponseReviewState();
        sessionReviewerOverrides = readSessionReviewerOverrides(extensionContext.sessionManager.getBranch());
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
            event.messageType === "custom" &&
            event.message.customType === RESPONSE_REVIEWER_HANDOFF_MESSAGE_TYPE;
        if (!isCooReviewHandoff) await resetResponseReviewState();
    });

    extensionApi.on("agent_settled", async (event, extensionContext) => {
        clearActiveDelegation();
        await delegationActionJournalStore.clear();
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
        const branchEntries = extensionContext.sessionManager.getBranch();
        const reviewContext = extractResponseReviewContext(branchEntries);
        if (reviewContext.kind !== "found") {
            resetResponseReviewState();
            reportResponseReviewWarning(
                extensionContext,
                reviewContext.kind === "missing_user_request"
                    ? "Automatic response review skipped: no user request found in this session."
                    : "Automatic response review skipped: no Lead response found after the latest user request.",
            );
            setIdleStatus(extensionContext);
            return;
        }
        void runResponseReviewPass(extensionContext, reviewContext, branchEntries);
    });

    extensionApi.on("session_tree", async (_event, extensionContext) => {
        clearActiveDelegation();
        await delegationActionJournalStore.clear();
        await resetResponseReviewState();
        sessionReviewerOverrides = readSessionReviewerOverrides(extensionContext.sessionManager.getBranch());
        setIdleStatus(extensionContext);
    });

    extensionApi.on("session_shutdown", async () => {
        clearActiveDelegation();
        await delegationActionJournalStore.clear();
        await resetResponseReviewState();
    });

    extensionApi.on("input", async () => {
        await resetResponseReviewState();
    });
}
