import {
    truncateToVisualLines,
    type KeybindingsManager,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import { formatLeadReviewerReportForUser } from "./lead-reviewer.ts";

const LEAD_REVIEWER_REPORT_DIALOG_MAX_LINES = 24;
const LEAD_REVIEWER_REPORT_DIALOG_CHROME_LINES = 2;

export interface LeadReviewerReportDialogTui {
    terminal: { rows: number };
    requestRender(): void;
}

export interface LeadReviewerReportDialogComponent {
    render(width: number): string[];
    handleInput(data: string): void;
    invalidate(): void;
    dispose(): void;
}

export interface LeadReviewerReportDialogOptions {
    report: string;
    tui: LeadReviewerReportDialogTui;
    theme: Theme;
    keybindings: KeybindingsManager;
    signal: AbortSignal;
    done: (confirmed: boolean) => void;
}

function fitLeadReviewerReportDialogLine(text: string, width: number): string {
    if (width <= 0) return "";
    return truncateToVisualLines(text, 1, width, 0, "start").visualLines[0] ?? "";
}

function formatLeadReviewerReportDialogControls(theme: Theme): string {
    return [
        `${theme.fg("accent", "y/Enter")}${theme.fg("muted", " send to Lead")}`,
        `${theme.fg("accent", "n/Esc")}${theme.fg("muted", " don't send")}`,
        theme.fg("dim", "↑↓/PgUp/PgDn scroll"),
    ].join(theme.fg("muted", "  ·  "));
}

export function createLeadReviewerReportDialog(
    options: LeadReviewerReportDialogOptions,
): LeadReviewerReportDialogComponent {
    const formattedReport = formatLeadReviewerReportForUser(options.report);
    let cachedWidth = -1;
    let cachedReportLines: string[] = [];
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
            .map((line) => options.theme.fg("text", line))
            .join("\n");
        const renderedLines =
            width > 0
                ? [...truncateToVisualLines(styledReport, Number.POSITIVE_INFINITY, width, 0, "start").visualLines]
                : [];
        cachedReportLines = renderedLines.length > 0 ? renderedLines : [""];
        cachedWidth = width;
        return cachedReportLines;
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
            const reportLines = reportLinesForWidth(width);
            totalReportLines = reportLines.length;
            const availableRows = Math.max(1, options.tui.terminal.rows - 2);
            const maximumDialogLines = Math.min(availableRows, LEAD_REVIEWER_REPORT_DIALOG_MAX_LINES);
            const controlsLine = fitLeadReviewerReportDialogLine(
                formatLeadReviewerReportDialogControls(options.theme),
                width,
            );
            if (maximumDialogLines === 1) return [controlsLine];
            if (maximumDialogLines === 2) {
                const header = options.theme.fg(
                    "accent",
                    options.theme.bold(`Lead-Reviewer report (${totalReportLines} lines)`),
                );
                return [fitLeadReviewerReportDialogLine(header, width), controlsLine];
            }
            viewportHeight = Math.max(1, maximumDialogLines - LEAD_REVIEWER_REPORT_DIALOG_CHROME_LINES);
            clampScrollOffset();
            const firstVisibleLine = scrollOffset + 1;
            const lastVisibleLine = Math.min(totalReportLines, scrollOffset + viewportHeight);
            const header = options.theme.fg(
                "accent",
                options.theme.bold(
                    `Lead-Reviewer report (lines ${firstVisibleLine}-${lastVisibleLine} of ${totalReportLines})`,
                ),
            );
            const headerLine = fitLeadReviewerReportDialogLine(header, width);
            const visibleLines = reportLines.slice(scrollOffset, scrollOffset + viewportHeight);
            return [headerLine, ...visibleLines, controlsLine];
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
        },
        dispose(): void {
            finish(false);
        },
    };
}
