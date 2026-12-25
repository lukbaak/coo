import {
    truncateToVisualLines,
    type KeybindingsManager,
    type Theme,
    type ThemeBg,
} from "@earendil-works/pi-coding-agent";
import { formatResponseReviewerReportForUser } from "./response-reviewer.ts";

const RESPONSE_REVIEWER_REPORT_FULL_SCROLL_HINT = "↑↓/PgUp/PgDn scroll";
const RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT = "↑↓ scroll";

export interface ResponseReviewerReportDialogTui {
    terminal: { rows: number };
    requestRender(): void;
}

export interface ResponseReviewerReportDialogComponent {
    render(width: number): string[];
    handleInput(data: string): void;
    invalidate(): void;
    dispose(): void;
}

export interface ResponseReviewerReportDialogOptions {
    report: string;
    tui: ResponseReviewerReportDialogTui;
    theme: Theme;
    keybindings: KeybindingsManager;
    signal: AbortSignal;
    done: (confirmed: boolean) => void;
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

function formatResponseReviewerReportControls(theme: Theme, width: number): string {
    if (width <= 0) return "";
    const variants = [
        formatControlsVariant(
            theme,
            [
                ["y/Enter", " send to Lead"],
                ["n/Esc", " don't send"],
            ],
            RESPONSE_REVIEWER_REPORT_FULL_SCROLL_HINT,
        ),
        formatControlsVariant(
            theme,
            [
                ["y/Enter", " send"],
                ["n/Esc", " discard"],
            ],
            RESPONSE_REVIEWER_REPORT_FULL_SCROLL_HINT,
        ),
        formatControlsVariant(
            theme,
            [
                ["y/Enter", " send"],
                ["n/Esc", " discard"],
            ],
            RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT,
        ),
        formatControlsVariant(
            theme,
            [
                ["y", " send"],
                ["n", " discard"],
            ],
            RESPONSE_REVIEWER_REPORT_SHORT_SCROLL_HINT,
        ),
        formatControlsVariant(
            theme,
            [
                ["y/Enter", " send"],
                ["n/Esc", " discard"],
            ],
            undefined,
        ),
        formatControlsVariant(
            theme,
            [
                ["y", " send"],
                ["n", " discard"],
            ],
            undefined,
        ),
        formatControlsVariant(
            theme,
            [
                ["y", " send"],
                ["n", " no"],
            ],
            undefined,
        ),
        formatControlsVariant(theme, [["y/n", ""]], undefined),
    ];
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

export function createResponseReviewerReportDialog(
    options: ResponseReviewerReportDialogOptions,
): ResponseReviewerReportDialogComponent {
    const formattedReport = formatResponseReviewerReportForUser(options.report);
    let cachedWidth = -1;
    let cachedReportLines: string[] = [];
    let cachedControlsWidth = -1;
    let cachedControlsLine = "";
    let scrollOffset = 0;
    let viewportHeight = 1;
    let totalReportLines = 1;
    let closed = false;

    function finish(confirmed: boolean): void {
        if (closed) return;
        closed = true;
        options.signal.removeEventListener("abort", handleAbort);
        options.done(confirmed);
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
        if (cachedControlsWidth === width) return cachedControlsLine;
        cachedControlsLine = options.theme.bg(
            "selectedBg",
            formatResponseReviewerReportControls(options.theme, width),
        );
        cachedControlsWidth = width;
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

    options.signal.addEventListener("abort", handleAbort, { once: true });
    if (options.signal.aborted) finish(false);

    return {
        render(width: number): string[] {
            if (closed) return [];
            const terminalHeight = Math.floor(options.tui.terminal.rows);
            if (terminalHeight <= 0) return [];
            const renderWidth = Math.floor(width);
            if (renderWidth <= 0) return Array.from({ length: terminalHeight }, () => "");
            const reportLines = reportLinesForWidth(renderWidth);
            totalReportLines = reportLines.length;
            const controlsLine = controlsLineForWidth(renderWidth);
            if (terminalHeight === 1) {
                viewportHeight = 1;
                clampScrollOffset();
                return [controlsLine];
            }
            const separatorLineCount = terminalHeight >= 5 ? 2 : terminalHeight === 4 ? 1 : 0;
            const bodyHeight = Math.max(0, terminalHeight - 2 - separatorLineCount);
            viewportHeight = Math.max(1, bodyHeight);
            clampScrollOffset();
            const headerLine =
                bodyHeight > 0
                    ? formatResponseReviewerReportHeader(
                          options.theme,
                          renderWidth,
                          scrollOffset + 1,
                          Math.min(totalReportLines, scrollOffset + bodyHeight),
                          totalReportLines,
                      )
                    : formatResponseReviewerReportHeader(options.theme, renderWidth, undefined, undefined, totalReportLines);
            const lines: string[] = [headerLine];
            if (separatorLineCount === 2) {
                lines.push(formatResponseReviewerReportSeparator(options.theme, renderWidth));
            }
            if (bodyHeight > 0) {
                const visibleReportLines = reportLines.slice(scrollOffset, scrollOffset + bodyHeight);
                lines.push(...visibleReportLines);
                const emptyBodyLine = options.theme.bg("userMessageBg", " ".repeat(renderWidth));
                for (let index = visibleReportLines.length; index < bodyHeight; index += 1) {
                    lines.push(emptyBodyLine);
                }
            }
            if (separatorLineCount >= 1) {
                lines.push(formatResponseReviewerReportSeparator(options.theme, renderWidth));
            }
            lines.push(controlsLine);
            return lines;
        },
        handleInput(data: string): void {
            if (closed) return;
            if (options.keybindings.matches(data, "tui.select.confirm") || data === "y" || data === "Y") {
                finish(true);
                return;
            }
            if (options.keybindings.matches(data, "tui.select.cancel") || data === "n" || data === "N") {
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
        },
        invalidate(): void {
            cachedWidth = -1;
            cachedReportLines = [];
            cachedControlsWidth = -1;
            cachedControlsLine = "";
        },
        dispose(): void {
            finish(false);
        },
    };
}
