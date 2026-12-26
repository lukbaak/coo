import {
    truncateToVisualLines,
    type KeybindingsManager,
    type Theme,
    type ThemeBg,
} from "@earendil-works/pi-coding-agent";
import { Input, visibleWidth, type Focusable } from "@earendil-works/pi-tui";
import {
    formatResponseReviewerReportForUser,
    normalizeResponseReviewerUserComment,
} from "./response-reviewer.ts";

const RESPONSE_REVIEWER_REPORT_FULL_SCROLL_HINT = "↑↓/PgUp/PgDn scroll";
const RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT = "↑↓ scroll";
const RESPONSE_REVIEWER_REPORT_COMMENT_LABEL = "Comment for Lead: ";
const RESPONSE_REVIEWER_REPORT_COMMENT_PLACEHOLDER = "one-line comment for the Lead";

export interface ResponseReviewerReportDialogTui {
    terminal: { rows: number };
    requestRender(): void;
}

export interface ResponseReviewerReportDialogComponent extends Focusable {
    render(width: number): string[];
    handleInput(data: string): void;
    invalidate(): void;
    dispose(): void;
}

export interface ResponseReviewerReportDialogResult {
    confirmed: boolean;
    userComment?: string;
}

export interface ResponseReviewerReportDialogOptions {
    report: string;
    tui: ResponseReviewerReportDialogTui;
    theme: Theme;
    keybindings: KeybindingsManager;
    signal: AbortSignal;
    done: (result: ResponseReviewerReportDialogResult) => void;
}

function fitResponseReviewerReportDialogLine(text: string, width: number): string {
    if (width <= 0) return "";
    const visualLine = truncateToVisualLines(text, 1, width, 0, "start").visualLines[0];
    return visualLine ?? " ".repeat(width);
}

function backgroundColorLine(theme: Theme, backgroundColor: ThemeBg, text: string, width: number): string {
    return theme.bg(backgroundColor, fitResponseReviewerReportDialogLine(text, width));
}

function formatControlHint(theme: Theme, key: string, label: string): string {
    return `${theme.fg("accent", key)}${theme.fg("text", label)}`;
}

function formatControlsVariant(
    theme: Theme,
    entries: Array<[string, string]>,
    scrollHint: string | undefined,
): string {
    const parts = entries.map(([key, label]) => formatControlHint(theme, key, label));
    if (scrollHint) parts.push(theme.fg("text", scrollHint));
    return parts.join(theme.fg("muted", "  ·  "));
}

function fitControlsVariant(variants: string[], width: number): string {
    for (const variant of variants) {
        const visualLines = truncateToVisualLines(
            variant,
            Number.POSITIVE_INFINITY,
            width,
            0,
            "start",
        ).visualLines;
        if (visualLines.length === 1) return visualLines[0] ?? " ".repeat(width);
    }
    return fitResponseReviewerReportDialogLine(variants[variants.length - 1] ?? "", width);
}

function formatResponseReviewerReportControls(
    theme: Theme,
    width: number,
    editingComment: boolean,
    hasCommentDraft: boolean,
): string {
    if (width <= 0) return "";
    if (editingComment) {
        return fitControlsVariants(
            theme,
            [
                { entries: [["Enter/Esc", " back to report"]] },
                { entries: [["Enter/Esc", " back"]] },
                { entries: [["Enter/Esc", ""]] },
            ],
            width,
        );
    }
    const commentLeadAction = hasCommentDraft ? "edit comment for the Lead" : "add comment for the Lead";
    const commentAction = hasCommentDraft ? "edit comment" : "add comment";
    const commentShortAction = hasCommentDraft ? "edit" : "comment";
    return fitControlsVariants(
        theme,
        [
            {
                entries: [
                    ["c", ` ${commentLeadAction}`],
                    ["y", " send to Lead"],
                    ["n", " don't send"],
                ],
                scrollHint: RESPONSE_REVIEWER_REPORT_FULL_SCROLL_HINT,
            },
            {
                entries: [
                    ["c", ` ${commentLeadAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
                scrollHint: RESPONSE_REVIEWER_REPORT_FULL_SCROLL_HINT,
            },
            {
                entries: [
                    ["c", ` ${commentLeadAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
                scrollHint: RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT,
            },
            {
                entries: [
                    ["c", ` ${commentLeadAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
            },
            {
                entries: [
                    ["c", ` ${commentAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
                scrollHint: RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT,
            },
            {
                entries: [
                    ["c", ` ${commentShortAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
                scrollHint: RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT,
            },
            {
                entries: [
                    ["c", ` ${commentAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
            },
            {
                entries: [
                    ["c", ` ${commentShortAction}`],
                    ["y", " send"],
                    ["n", " discard"],
                ],
            },
            {
                entries: [
                    ["c", ` ${commentShortAction}`],
                    ["y", " send"],
                    ["n", " no"],
                ],
            },
            {
                entries: [
                    ["c", ` ${commentShortAction}`],
                    ["y/n", ""],
                ],
            },
            { entries: [["c/y/n", ""]] },
        ],
        width,
    );
}

function fitControlsVariants(
    theme: Theme,
    variants: Array<{ entries: Array<[string, string]>; scrollHint?: string }>,
    width: number,
): string {
    return fitControlsVariant(
        variants.map(({ entries, scrollHint }) => formatControlsVariant(theme, entries, scrollHint)),
        width,
    );
}

function formatResponseReviewerReportHeader(
    theme: Theme,
    width: number,
    firstVisibleLine: number | undefined,
    lastVisibleLine: number | undefined,
    totalReportLines: number,
): string {
    const headerText =
        firstVisibleLine !== undefined && lastVisibleLine !== undefined
            ? `Reviewer report (lines ${firstVisibleLine}-${lastVisibleLine} of ${totalReportLines})`
            : `Reviewer report (${totalReportLines} lines)`;
    return backgroundColorLine(theme, "selectedBg", theme.fg("accent", theme.bold(headerText)), width);
}

function formatResponseReviewerReportSeparator(theme: Theme, width: number): string {
    if (width <= 0) return "";
    return theme.bg("userMessageBg", theme.fg("border", "─".repeat(width)));
}

function formatResponseReviewerReportCommentLine(theme: Theme, width: number, draft: string): string {
    if (width <= 0) return "";
    const label = theme.fg("accent", theme.bold(RESPONSE_REVIEWER_REPORT_COMMENT_LABEL));
    const body =
        draft.length > 0
            ? theme.fg("userMessageText", draft)
            : theme.fg("muted", RESPONSE_REVIEWER_REPORT_COMMENT_PLACEHOLDER);
    return backgroundColorLine(theme, "userMessageBg", `${label}${body}`, width);
}

interface ResponseReviewerReportDialogLayout {
    includeHeader: boolean;
    includeTopSeparator: boolean;
    includeBottomSeparator: boolean;
    bodyHeight: number;
}

function responseReviewerReportDialogLayout(
    terminalHeight: number,
    showCommentLine: boolean,
): ResponseReviewerReportDialogLayout {
    if (!showCommentLine) {
        const separatorLineCount = terminalHeight >= 5 ? 2 : terminalHeight === 4 ? 1 : 0;
        return {
            includeHeader: true,
            includeTopSeparator: separatorLineCount === 2,
            includeBottomSeparator: separatorLineCount >= 1,
            bodyHeight: Math.max(0, terminalHeight - 2 - separatorLineCount),
        };
    }
    return {
        includeHeader: terminalHeight >= 4,
        includeTopSeparator: terminalHeight >= 5,
        includeBottomSeparator: false,
        bodyHeight:
            terminalHeight >= 5
                ? terminalHeight - 4
                : terminalHeight === 4 || terminalHeight === 3
                  ? 1
                  : 0,
    };
}

export function createResponseReviewerReportDialog(
    options: ResponseReviewerReportDialogOptions,
): ResponseReviewerReportDialogComponent {
    const formattedReport = formatResponseReviewerReportForUser(options.report);
    let cachedWidth = -1;
    let cachedReportLines: string[] = [];
    let cachedControlsWidth = -1;
    let cachedControlsState = "";
    let cachedControlsLine = "";
    let scrollOffset = 0;
    let viewportHeight = 1;
    let totalReportLines = 1;
    let closed = false;
    let editingComment = false;
    let focused = false;
    const commentInput = new Input({
        prompt: "",
        placeholder: RESPONSE_REVIEWER_REPORT_COMMENT_PLACEHOLDER,
        placeholderStyle: (text) => options.theme.fg("muted", text),
    });

    function currentCommentDraft(): string {
        return commentInput.getValue();
    }

    function finish(confirmed: boolean): void {
        if (closed) return;
        closed = true;
        options.signal.removeEventListener("abort", handleAbort);
        const userComment = confirmed
            ? normalizeResponseReviewerUserComment(currentCommentDraft())
            : undefined;
        options.done(userComment ? { confirmed: true, userComment } : { confirmed });
    }

    function handleAbort(): void {
        finish(false);
    }

    function reportLinesForWidth(width: number): string[] {
        if (cachedWidth === width) return cachedReportLines;
        const styledReport = formattedReport
            .split("\n")
            .map((line) => options.theme.fg("userMessageText", line))
            .join("\n");
        const renderedLines =
            width > 0
                ? [...truncateToVisualLines(styledReport, Number.POSITIVE_INFINITY, width, 0, "start").visualLines]
                : [];
        const fullWidthLines = renderedLines.length > 0 ? renderedLines : [width > 0 ? " ".repeat(width) : ""];
        cachedReportLines = fullWidthLines.map((line) => options.theme.bg("userMessageBg", line));
        cachedWidth = width;
        return cachedReportLines;
    }

    function controlsLineForWidth(width: number): string {
        const hasCommentDraft = currentCommentDraft().length > 0;
        const controlsState = `${editingComment ? "editing" : "navigating"}:${hasCommentDraft ? "draft" : "empty"}`;
        if (cachedControlsWidth === width && cachedControlsState === controlsState) {
            return cachedControlsLine;
        }
        cachedControlsLine = options.theme.bg(
            "selectedBg",
            formatResponseReviewerReportControls(options.theme, width, editingComment, hasCommentDraft),
        );
        cachedControlsWidth = width;
        cachedControlsState = controlsState;
        return cachedControlsLine;
    }

    function maximumScrollOffset(): number {
        return Math.max(0, totalReportLines - viewportHeight);
    }

    function clampScrollOffset(): void {
        scrollOffset = Math.max(0, Math.min(scrollOffset, maximumScrollOffset()));
    }

    function shiftScroll(delta: number): void {
        scrollOffset += delta;
        clampScrollOffset();
        options.tui.requestRender();
    }

    function handleCommentEditingInput(data: string): void {
        if (options.keybindings.matches(data, "tui.input.newLine") || data === "\n") {
            return;
        }
        if (
            options.keybindings.matches(data, "tui.select.confirm") ||
            options.keybindings.matches(data, "tui.input.submit") ||
            data === "\r"
        ) {
            editingComment = false;
            options.tui.requestRender();
            return;
        }
        if (options.keybindings.matches(data, "tui.select.cancel") || data === "\x1b") {
            editingComment = false;
            options.tui.requestRender();
            return;
        }
        commentInput.handleInput(data);
        options.tui.requestRender();
    }

    function editingCommentLineForWidth(width: number): string {
        if (width <= 0) return "";
        const labelWidth = visibleWidth(RESPONSE_REVIEWER_REPORT_COMMENT_LABEL);
        const showLabel = width > labelWidth;
        const labelStyled = showLabel
            ? options.theme.fg("accent", options.theme.bold(RESPONSE_REVIEWER_REPORT_COMMENT_LABEL))
            : "";
        const inputWidth = showLabel ? width - labelWidth : width;
        const inputLine = commentInput.render(inputWidth)[0] ?? "";
        return options.theme.bg(
            "selectedBg",
            `${labelStyled}${options.theme.fg("userMessageText", inputLine)}`,
        );
    }

    function handleReportNavigationInput(data: string): void {
        if (data === "c" || data === "C") {
            editingComment = true;
            options.tui.requestRender();
            return;
        }
        if (data === "y") {
            finish(true);
            return;
        }
        if (data === "n") {
            finish(false);
            return;
        }
        if (options.keybindings.matches(data, "tui.select.up") || data === "k") {
            shiftScroll(-1);
            return;
        }
        if (options.keybindings.matches(data, "tui.select.down") || data === "j") {
            shiftScroll(1);
            return;
        }
        if (options.keybindings.matches(data, "tui.select.pageUp") || data === "b") {
            shiftScroll(-viewportHeight);
            return;
        }
        if (options.keybindings.matches(data, "tui.select.pageDown") || data === "f") {
            shiftScroll(viewportHeight);
            return;
        }
        if (data === "g") {
            scrollOffset = 0;
            clampScrollOffset();
            options.tui.requestRender();
            return;
        }
        if (data === "G") {
            scrollOffset = maximumScrollOffset();
            clampScrollOffset();
            options.tui.requestRender();
        }
    }

    function headerLineForWidth(renderWidth: number, bodyHeight: number): string {
        return bodyHeight > 0
            ? formatResponseReviewerReportHeader(
                  options.theme,
                  renderWidth,
                  scrollOffset + 1,
                  Math.min(totalReportLines, scrollOffset + bodyHeight),
                  totalReportLines,
              )
            : formatResponseReviewerReportHeader(
                  options.theme,
                  renderWidth,
                  undefined,
                  undefined,
                  totalReportLines,
              );
    }

    function visibleReportBodyLines(renderWidth: number, bodyHeight: number): string[] {
        const reportLines = reportLinesForWidth(renderWidth);
        const visibleReportLines = reportLines.slice(scrollOffset, scrollOffset + bodyHeight);
        const emptyBodyLine = options.theme.bg("userMessageBg", " ".repeat(renderWidth));
        const lines = [...visibleReportLines];
        for (let index = visibleReportLines.length; index < bodyHeight; index += 1) {
            lines.push(emptyBodyLine);
        }
        return lines;
    }

    options.signal.addEventListener("abort", handleAbort, { once: true });
    if (options.signal.aborted) finish(false);

    return {
        get focused(): boolean {
            return focused;
        },
        set focused(value: boolean) {
            focused = value;
            commentInput.focused = value;
        },
        render(width: number): string[] {
            if (closed) return [];
            const terminalHeight = Math.floor(options.tui.terminal.rows);
            if (terminalHeight <= 0) return [];
            const renderWidth = Math.floor(width);
            if (renderWidth <= 0) return Array.from({ length: terminalHeight }, () => "");
            const reportLines = reportLinesForWidth(renderWidth);
            totalReportLines = reportLines.length;
            const controlsLine = controlsLineForWidth(renderWidth);
            const commentDraft = currentCommentDraft();
            const showCommentLine = editingComment || commentDraft.length > 0;
            if (terminalHeight === 1) {
                viewportHeight = 1;
                clampScrollOffset();
                if (editingComment) return [editingCommentLineForWidth(renderWidth)];
                return [controlsLine];
            }
            const layout = responseReviewerReportDialogLayout(terminalHeight, showCommentLine);
            viewportHeight = Math.max(1, layout.bodyHeight);
            clampScrollOffset();
            const lines: string[] = [];
            if (layout.includeHeader) lines.push(headerLineForWidth(renderWidth, layout.bodyHeight));
            if (layout.includeTopSeparator) {
                lines.push(formatResponseReviewerReportSeparator(options.theme, renderWidth));
            }
            if (layout.bodyHeight > 0) lines.push(...visibleReportBodyLines(renderWidth, layout.bodyHeight));
            if (showCommentLine) {
                lines.push(
                    editingComment
                        ? editingCommentLineForWidth(renderWidth)
                        : formatResponseReviewerReportCommentLine(options.theme, renderWidth, commentDraft),
                );
            }
            if (layout.includeBottomSeparator) {
                lines.push(formatResponseReviewerReportSeparator(options.theme, renderWidth));
            }
            lines.push(controlsLine);
            return lines;
        },
        handleInput(data: string): void {
            if (closed) return;
            if (editingComment) {
                handleCommentEditingInput(data);
                return;
            }
            handleReportNavigationInput(data);
        },
        invalidate(): void {
            cachedWidth = -1;
            cachedReportLines = [];
            cachedControlsWidth = -1;
            cachedControlsState = "";
            cachedControlsLine = "";
            commentInput.invalidate();
        },
        dispose(): void {
            finish(false);
        },
    };
}
