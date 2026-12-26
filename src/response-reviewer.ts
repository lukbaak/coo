import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ResponseReviewerAgent, ResponseReviewerModelSelection } from "./agent-host.ts";
import { parseThinkingLevel } from "./reviewer-overrides.ts";

export const RESPONSE_REVIEWER_REPORT_ENTRY_TYPE = "coo_response_reviewer_report";
export const RESPONSE_REVIEWER_HANDOFF_MESSAGE_TYPE = "coo_response_reviewer_handoff";
export const RESPONSE_REVIEWER_TRANSCRIPT_DIRECTORY = ".agents/tmp/coo/reviewer";

export type ResponseReviewContextResult =
    | { kind: "found"; userRequest: string; leadResponse: string }
    | { kind: "missing_user_request" }
    | { kind: "missing_lead_response" };

function contentText(content: unknown): string {
    if (typeof content === "string") return content.trim();
    if (!Array.isArray(content)) return "";
    const textParts: string[] = [];
    for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const candidate = part as { type?: unknown; text?: unknown };
        if (candidate.type === "text" && typeof candidate.text === "string" && candidate.text.trim().length > 0) {
            textParts.push(candidate.text);
        }
    }
    return textParts.join("\n").trim();
}

export function extractResponseReviewContext(entries: readonly SessionEntry[]): ResponseReviewContextResult {
    let latestUserRequest: string | undefined;
    let latestUserRequestIndex = -1;
    let latestLeadResponse: string | undefined;
    let latestLeadResponseIndex = -1;
    entries.forEach((entry, index) => {
        if (entry.type !== "message") return;
        const message = entry.message;
        if (message.role === "user") {
            const text = contentText(message.content);
            if (!text) return;
            latestUserRequest = text;
            latestUserRequestIndex = index;
            return;
        }
        if (message.role === "assistant") {
            const text = contentText(message.content);
            if (!text) return;
            latestLeadResponse = text;
            latestLeadResponseIndex = index;
        }
    });
    if (latestUserRequest === undefined) return { kind: "missing_user_request" };
    if (latestLeadResponse === undefined || latestLeadResponseIndex <= latestUserRequestIndex) {
        return { kind: "missing_lead_response" };
    }
    return { kind: "found", userRequest: latestUserRequest, leadResponse: latestLeadResponse };
}

interface ResponseReviewerTranscriptRecord {
    role: "user" | "agent";
    content: string;
}

export function formatResponseReviewerTranscript(entries: readonly SessionEntry[]): string {
    const transcriptRecords: ResponseReviewerTranscriptRecord[] = [];
    for (const entry of entries) {
        if (entry.type !== "message") continue;
        const message = entry.message;
        if (message.role !== "user" && message.role !== "assistant") continue;
        const text = contentText(message.content);
        if (!text) continue;
        transcriptRecords.push({
            role: message.role === "user" ? "user" : "agent",
            content: text,
        });
    }
    if (transcriptRecords.length === 0) return "";
    return `${transcriptRecords.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

export interface ResponseReviewerTranscriptFile {
    relativePath: string;
    absolutePath: string;
}

function responseReviewerTranscriptFileName(now: Date): string {
    const timestamp = now.toISOString().replace(/[:.]/g, "-");
    return `response-reviewer-transcript-${timestamp}-${randomUUID()}.jsonl`;
}

export async function removeResponseReviewerTranscriptFile(
    transcriptFile: ResponseReviewerTranscriptFile,
): Promise<void> {
    try {
        await rm(transcriptFile.absolutePath, { force: true });
    } catch {
    }
}

export async function writeResponseReviewerTranscriptFile(
    cwd: string,
    entries: readonly SessionEntry[],
    now: Date = new Date(),
): Promise<ResponseReviewerTranscriptFile> {
    const fileName = responseReviewerTranscriptFileName(now);
    const relativePath = `${RESPONSE_REVIEWER_TRANSCRIPT_DIRECTORY}/${fileName}`;
    const absolutePath = join(cwd, RESPONSE_REVIEWER_TRANSCRIPT_DIRECTORY, fileName);
    const transcriptFile = { relativePath, absolutePath };
    try {
        await mkdir(join(cwd, RESPONSE_REVIEWER_TRANSCRIPT_DIRECTORY), { recursive: true });
        await writeFile(absolutePath, formatResponseReviewerTranscript(entries), "utf8");
    } catch (error) {
        await removeResponseReviewerTranscriptFile(transcriptFile);
        throw error;
    }
    return transcriptFile;
}

export async function withResponseReviewerTranscriptFile<T>(
    cwd: string,
    entries: readonly SessionEntry[],
    runReview: (transcriptPath: string) => Promise<T>,
): Promise<T> {
    const transcriptFile = await writeResponseReviewerTranscriptFile(cwd, entries);
    try {
        return await runReview(transcriptFile.relativePath);
    } finally {
        await removeResponseReviewerTranscriptFile(transcriptFile);
    }
}

function formatReviewInstructionsSection(reviewInstructions: string | undefined): string[] {
    const trimmedReviewInstructions = reviewInstructions?.trim();
    if (!trimmedReviewInstructions) return [];
    return ["", "<review_instructions>", trimmedReviewInstructions, "</review_instructions>"];
}

export function formatResponseReviewerInitialPrompt(
    userRequest: string,
    leadResponse: string,
    transcriptPath: string,
    reviewInstructions?: string,
): string {
    return [
        "# Review",
        "",
        "Review the agent's response against <user_request> and the relevant state.",
        "",
        "<user_request>",
        userRequest.trim(),
        "</user_request>",
        "",
        "<agent_response>",
        leadResponse.trim(),
        "</agent_response>",
        "",
        "<conversation_transcript>",
        transcriptPath.trim(),
        "</conversation_transcript>",
        ...formatReviewInstructionsSection(reviewInstructions),
    ].join("\n");
}

export function formatResponseReviewerFollowupPrompt(
    leadResponse: string,
    transcriptPath: string,
    reviewInstructions?: string,
): string {
    return [
        "# Follow-Up Review",
        "",
        "Review the agent's latest response against <user_request> and the relevant state.",
        "",
        "<agent_response>",
        leadResponse.trim(),
        "</agent_response>",
        "",
        "<conversation_transcript>",
        transcriptPath.trim(),
        "</conversation_transcript>",
        ...formatReviewInstructionsSection(reviewInstructions),
    ].join("\n");
}

export interface ResponseReviewerReportEntryData {
    report: string;
    userComment?: string;
}

export type ResponseReviewerReportEntryValue = ResponseReviewerReportEntryData | string;

export function normalizeResponseReviewerUserComment(userComment: string | undefined): string | undefined {
    const trimmedUserComment = userComment?.trim();
    return trimmedUserComment ? trimmedUserComment : undefined;
}

export function formatResponseReviewerReportForUser(report: string, userComment?: string): string {
    const sections = ["## Reviewer Report", "", report.trim()];
    const normalizedUserComment = normalizeResponseReviewerUserComment(userComment);
    if (normalizedUserComment) {
        sections.push("", "## Comment for Lead", "", normalizedUserComment);
    }
    return sections.join("\n");
}

export function parseResponseReviewerReportEntryValue(
    value: unknown,
): ResponseReviewerReportEntryValue | undefined {
    if (typeof value === "string") return value ? value : undefined;
    if (!value || typeof value !== "object") return undefined;
    const candidate = value as { report?: unknown; userComment?: unknown };
    if (typeof candidate.report !== "string") return undefined;
    if (candidate.userComment !== undefined && typeof candidate.userComment !== "string") return undefined;
    return candidate.userComment === undefined
        ? { report: candidate.report }
        : { report: candidate.report, userComment: candidate.userComment };
}

export function formatResponseReviewerReportEntryForUser(entryValue: ResponseReviewerReportEntryValue): string {
    if (typeof entryValue === "string") return formatResponseReviewerReportForUser(entryValue);
    return formatResponseReviewerReportForUser(entryValue.report, entryValue.userComment);
}

function formatResponseReviewerUserCommentSection(userComment: string | undefined): string[] {
    const normalizedUserComment = normalizeResponseReviewerUserComment(userComment);
    if (!normalizedUserComment) return [];
    return [
        "",
        "The user added this comment about how to interpret the report. Where it conflicts with the reviewer report, the user comment takes precedence:",
        "",
        "<user_comment>",
        normalizedUserComment,
        "</user_comment>",
    ];
}

export function formatResponseReviewerHandoffMessage(report: string, userComment?: string): string {
    return [
        "An independent reviewer produced this advisory report on your response:",
        "",
        "<reviewer_report>",
        report.trim(),
        "</reviewer_report>",
        ...formatResponseReviewerUserCommentSection(userComment),
        "",
        "Decide whether any follow-up action is needed, and respond with any updates or reasoning.",
    ].join("\n");
}

function thinkingSuffixFromModelPattern(modelPattern: string): string | undefined {
    const colonIndex = modelPattern.lastIndexOf(":");
    if (colonIndex === -1) return undefined;
    return parseThinkingLevel(modelPattern.slice(colonIndex + 1));
}

export type ResponseReviewerSelectionKeyInput = ResponseReviewerModelSelection;

export function responseReviewerSelectionKey(input: ResponseReviewerSelectionKeyInput): string {
    const modelPattern = input.overrides.modelPattern?.trim() || undefined;
    const thinkingOverride = input.overrides.thinkingLevel?.trim() || undefined;
    const inheritedModel = input.model ? `${input.model.provider}/${input.model.id}` : undefined;
    const patternThinking = modelPattern ? thinkingSuffixFromModelPattern(modelPattern) : undefined;
    return JSON.stringify({
        model: modelPattern ?? inheritedModel ?? "",
        thinking: thinkingOverride ?? patternThinking ?? input.thinkingLevel ?? "",
    });
}

export interface ResponseReviewerReviewRequest {
    modelSelection: ResponseReviewerModelSelection;
    userRequest: string;
    leadResponse: string;
    transcriptPath: string;
    reviewInstructions?: string;
    createAgent: () => Promise<ResponseReviewerAgent>;
    signal?: AbortSignal;
}

interface RetainedResponseReviewerSession {
    agent: ResponseReviewerAgent;
    selectionKey: string;
    hasReviewContext: boolean;
}

export class ResponseReviewerSessionStore {
    private retainedSession: RetainedResponseReviewerSession | null = null;

    hasRetainedSession(): boolean {
        return this.retainedSession !== null;
    }

    clearRetainedSession(): boolean {
        const retainedSession = this.retainedSession;
        this.retainedSession = null;
        if (!retainedSession) return false;
        try {
            retainedSession.agent.dispose();
        } catch {
        }
        return true;
    }

    async runReview(request: ResponseReviewerReviewRequest): Promise<string> {
        if (request.signal?.aborted) {
            this.clearRetainedSession();
            throw new Error("Task aborted.");
        }
        const selectionKey = responseReviewerSelectionKey(request.modelSelection);
        let retainedSession = this.retainedSession;
        if (retainedSession && retainedSession.selectionKey !== selectionKey) {
            try {
                await retainedSession.agent.applyModelSelection(request.modelSelection);
            } catch (error) {
                this.clearRetainedSession();
                throw error;
            }
            if (request.signal?.aborted) {
                this.clearRetainedSession();
                throw new Error("Task aborted.");
            }
            retainedSession.selectionKey = selectionKey;
        }
        if (!retainedSession) {
            const agent = await request.createAgent();
            if (request.signal?.aborted) {
                try {
                    agent.dispose();
                } catch {
                }
                throw new Error("Task aborted.");
            }
            retainedSession = {
                agent,
                selectionKey,
                hasReviewContext: false,
            };
            this.retainedSession = retainedSession;
        }
        const promptText = retainedSession.hasReviewContext
            ? formatResponseReviewerFollowupPrompt(
                  request.leadResponse,
                  request.transcriptPath,
                  request.reviewInstructions,
              )
            : formatResponseReviewerInitialPrompt(
                  request.userRequest,
                  request.leadResponse,
                  request.transcriptPath,
                  request.reviewInstructions,
              );
        try {
            const review = await retainedSession.agent.review(promptText, request.signal);
            if (request.signal?.aborted) throw new Error("Task aborted.");
            retainedSession.hasReviewContext = true;
            return review.trim();
        } catch (error) {
            this.clearRetainedSession();
            throw error;
        }
    }
}
