import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = NonNullable<ExtensionContext["thinkingLevel"]>;

export interface ReviewerModelOverrides {
    modelPattern?: string;
    thinkingLevel?: string;
}

export interface SessionReviewerOverrides {
    modelPattern?: string | null;
    thinkingLevel?: ThinkingLevel | null;
}

export const REVIEWER_OVERRIDE_ENTRY_TYPE = "coo_reviewer_config";
export const REVIEWER_MODEL_FLAG = "coo-reviewer-model";
export const REVIEWER_THINKING_FLAG = "coo-reviewer-thinking";
export const REVIEWER_MODEL_ENV = "COO_REVIEWER_MODEL";
export const REVIEWER_THINKING_ENV = "COO_REVIEWER_THINKING";

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

const RESET_KEYWORDS = new Set(["reset", "inherit", "default"]);

export function isResetKeyword(value: string): boolean {
    return RESET_KEYWORDS.has(value.trim().toLowerCase());
}

export function parseThinkingLevel(value: string): ThinkingLevel | undefined {
    const normalized = value.trim().toLowerCase();
    return VALID_THINKING_LEVELS.find((level) => level === normalized);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripThinkingSuffix(modelPattern: string): string {
    const colonIndex = modelPattern.lastIndexOf(":");
    if (colonIndex === -1) return modelPattern;
    const suffix = modelPattern.slice(colonIndex + 1);
    return parseThinkingLevel(suffix) ? modelPattern.slice(0, colonIndex) : modelPattern;
}

export function mergeSessionReviewerOverrides(
    current: SessionReviewerOverrides,
    patch: SessionReviewerOverrides,
): SessionReviewerOverrides {
    return {
        ...current,
        ...("modelPattern" in patch ? { modelPattern: patch.modelPattern } : {}),
        ...("thinkingLevel" in patch ? { thinkingLevel: patch.thinkingLevel } : {}),
    };
}

export function readSessionReviewerOverrides(entries: readonly SessionEntry[]): SessionReviewerOverrides {
    let state: SessionReviewerOverrides = {};
    for (const entry of entries) {
        if (entry.type !== "custom" || entry.customType !== REVIEWER_OVERRIDE_ENTRY_TYPE) continue;
        if (!isRecord(entry.data)) continue;
        const patch: SessionReviewerOverrides = {};
        if ("modelPattern" in entry.data) {
            const rawModel = entry.data.modelPattern;
            if (rawModel === null) {
                patch.modelPattern = null;
            } else if (typeof rawModel === "string" && rawModel.trim()) {
                patch.modelPattern = rawModel.trim();
            }
        }
        if ("thinkingLevel" in entry.data) {
            const rawThinking = entry.data.thinkingLevel;
            if (rawThinking === null) {
                patch.thinkingLevel = null;
            } else if (typeof rawThinking === "string") {
                const parsed = parseThinkingLevel(rawThinking);
                if (parsed) patch.thinkingLevel = parsed;
            }
        }
        state = mergeSessionReviewerOverrides(state, patch);
    }
    return state;
}

export function resolveEffectiveReviewerOverrides(
    getFlagValue: (name: string) => boolean | string | undefined,
    sessionOverrides: SessionReviewerOverrides = {},
    env: Readonly<Record<string, string | undefined>> = process.env,
): ReviewerModelOverrides {
    const flagModel = getFlagValue(REVIEWER_MODEL_FLAG);
    const flagThinking = getFlagValue(REVIEWER_THINKING_FLAG);

    let modelPattern: string | undefined;
    if (sessionOverrides.modelPattern === null) {
        modelPattern = undefined;
    } else if (sessionOverrides.modelPattern !== undefined) {
        modelPattern = sessionOverrides.modelPattern.trim() || undefined;
    } else {
        modelPattern =
            (typeof flagModel === "string" ? flagModel.trim() : "") || env[REVIEWER_MODEL_ENV]?.trim() || undefined;
    }

    let thinkingLevel: string | undefined;
    if (sessionOverrides.thinkingLevel === null) {
        thinkingLevel = undefined;
    } else if (sessionOverrides.thinkingLevel !== undefined) {
        thinkingLevel = sessionOverrides.thinkingLevel;
    } else {
        thinkingLevel =
            (typeof flagThinking === "string" ? flagThinking.trim() : "") ||
            env[REVIEWER_THINKING_ENV]?.trim() ||
            undefined;
    }

    return {
        ...(modelPattern !== undefined ? { modelPattern } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    };
}

export function formatIdleLeadStatus(overrides: ReviewerModelOverrides): string {
    const modelPattern = overrides.modelPattern?.trim();
    const thinkingLevel = overrides.thinkingLevel?.trim();
    if (modelPattern && thinkingLevel) {
        return `coo: lead (reviewer: ${stripThinkingSuffix(modelPattern)}:${thinkingLevel})`;
    }
    if (modelPattern) {
        return `coo: lead (reviewer: ${modelPattern})`;
    }
    if (thinkingLevel) {
        return `coo: lead (reviewer thinking: ${thinkingLevel})`;
    }
    return "coo: lead";
}
