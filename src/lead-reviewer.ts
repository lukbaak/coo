import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { LeadReviewerAgent, LeadReviewerModelSelection } from "./agent-host.ts";
import { parseThinkingLevel } from "./reviewer-overrides.ts";

export const LEAD_REVIEWER_REPORT_ENTRY_TYPE = "coo_lead_reviewer_report";
export const LEAD_REVIEWER_HANDOFF_MARKER = "[coo lead-reviewer report]";

export type LeadReviewContextResult =
    | { kind: "found"; userRequest: string; leadResponse: string }
    | { kind: "missing_user_request" }
    | { kind: "missing_lead_response" };

function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const textParts: string[] = [];
    for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const candidate = part as { type?: unknown; text?: unknown };
        if (candidate.type === "text" && typeof candidate.text === "string") {
            textParts.push(candidate.text);
        }
    }
    return textParts.join("\n");
}

export function isLeadReviewerHandoffText(text: string): boolean {
    return text.trimStart().toLowerCase().startsWith(LEAD_REVIEWER_HANDOFF_MARKER);
}

export function extractLeadReviewContext(entries: readonly SessionEntry[]): LeadReviewContextResult {
    let latestUserRequest: string | undefined;
    let latestUserRequestIndex = -1;
    let latestLeadResponse: string | undefined;
    let latestLeadResponseIndex = -1;
    entries.forEach((entry, index) => {
        if (entry.type !== "message") return;
        const message = entry.message;
        if (message.role === "user") {
            const text = contentText(message.content).trim();
            if (!text || isLeadReviewerHandoffText(text)) return;
            latestUserRequest = text;
            latestUserRequestIndex = index;
            return;
        }
        if (message.role === "assistant") {
            const text = contentText(message.content).trim();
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

export function formatLeadReviewerInitialPrompt(userRequest: string, leadResponse: string): string {
    return [
        "# Review",
        "",
        "Review the latest agent response against the user's request and the current workspace.",
        "",
        "<user_request>",
        userRequest.trim(),
        "</user_request>",
        "",
        "<agent_response>",
        leadResponse.trim(),
        "</agent_response>",
    ].join("\n");
}

export function formatLeadReviewerFollowupPrompt(leadResponse: string): string {
    return [
        "# Follow-Up Review",
        "",
        "The agent responded again. The original user request and your previous review findings are in the retained conversation; review the latest agent response against the request and the current workspace.",
        "",
        "<agent_response>",
        leadResponse.trim(),
        "</agent_response>",
    ].join("\n");
}

export function formatLeadReviewerReportForUser(report: string): string {
    return ["## Reviewer Report", "", report.trim()].join("\n");
}

export function formatLeadReviewerHandoffMessage(report: string): string {
    return [
        LEAD_REVIEWER_HANDOFF_MARKER,
        "",
        "This is a Lead-Reviewer report on your previous Lead response against the user's request and the workspace.",
        "",
        "<reviewer_report>",
        report.trim(),
        "</reviewer_report>",
        "",
        "Evaluate whether any follow-up action is needed. Address valid issues and explain why any issue or suggestion should not be applied.",
    ].join("\n");
}

function thinkingSuffixFromModelPattern(modelPattern: string): string | undefined {
    const colonIndex = modelPattern.lastIndexOf(":");
    if (colonIndex === -1) return undefined;
    return parseThinkingLevel(modelPattern.slice(colonIndex + 1));
}

export type LeadReviewerSelectionKeyInput = LeadReviewerModelSelection;

export function leadReviewerSelectionKey(input: LeadReviewerSelectionKeyInput): string {
    const modelPattern = input.overrides.modelPattern?.trim() || undefined;
    const thinkingOverride = input.overrides.thinkingLevel?.trim() || undefined;
    const inheritedModel = input.model ? `${input.model.provider}/${input.model.id}` : undefined;
    const patternThinking = modelPattern ? thinkingSuffixFromModelPattern(modelPattern) : undefined;
    return JSON.stringify({
        model: modelPattern ?? inheritedModel ?? "",
        thinking: thinkingOverride ?? patternThinking ?? input.thinkingLevel ?? "",
    });
}

export interface LeadReviewerReviewRequest {
    modelSelection: LeadReviewerModelSelection;
    userRequest: string;
    leadResponse: string;
    createAgent: () => Promise<LeadReviewerAgent>;
    signal?: AbortSignal;
}

interface RetainedLeadReviewerSession {
    agent: LeadReviewerAgent;
    selectionKey: string;
    hasReviewContext: boolean;
}

export class LeadReviewerSessionStore {
    private retainedSession: RetainedLeadReviewerSession | null = null;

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

    async runReview(request: LeadReviewerReviewRequest): Promise<string> {
        if (request.signal?.aborted) {
            this.clearRetainedSession();
            throw new Error("Task aborted.");
        }
        const selectionKey = leadReviewerSelectionKey(request.modelSelection);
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
            ? formatLeadReviewerFollowupPrompt(request.leadResponse)
            : formatLeadReviewerInitialPrompt(request.userRequest, request.leadResponse);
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
