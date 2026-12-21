import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel = NonNullable<ExtensionContext["thinkingLevel"]>;

export interface VerifierModelOverrides {
    modelPattern?: string;
    thinkingLevel?: string;
}

export interface SessionVerifierOverrides {
    modelPattern?: string | null;
    thinkingLevel?: ThinkingLevel | null;
}

export interface ThinkingLevelOption {
    level: ThinkingLevel;
    description: string;
}

export const VERIFIER_OVERRIDE_ENTRY_TYPE = "coo_verifier_config";
export const VERIFIER_MODEL_FLAG = "coo-verifier-model";
export const VERIFIER_THINKING_FLAG = "coo-verifier-thinking";
export const VERIFIER_MODEL_ENV = "COO_VERIFIER_MODEL";
export const VERIFIER_THINKING_ENV = "COO_VERIFIER_THINKING";

export const THINKING_LEVEL_OPTIONS: readonly ThinkingLevelOption[] = [
    { level: "off", description: "No reasoning" },
    { level: "minimal", description: "Very brief reasoning (~1k tokens)" },
    { level: "low", description: "Light reasoning (~2k tokens)" },
    { level: "medium", description: "Moderate reasoning (~8k tokens)" },
    { level: "high", description: "Deep reasoning (~16k tokens)" },
    { level: "xhigh", description: "Extra-high reasoning (~32k tokens)" },
    { level: "max", description: "Maximum reasoning" },
];

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = THINKING_LEVEL_OPTIONS.map((option) => option.level);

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

export function mergeSessionVerifierOverrides(
    current: SessionVerifierOverrides,
    patch: SessionVerifierOverrides,
): SessionVerifierOverrides {
    return {
        ...current,
        ...("modelPattern" in patch ? { modelPattern: patch.modelPattern } : {}),
        ...("thinkingLevel" in patch ? { thinkingLevel: patch.thinkingLevel } : {}),
    };
}

export function readSessionVerifierOverrides(entries: readonly SessionEntry[]): SessionVerifierOverrides {
    let state: SessionVerifierOverrides = {};
    for (const entry of entries) {
        if (entry.type !== "custom" || entry.customType !== VERIFIER_OVERRIDE_ENTRY_TYPE) continue;
        if (!isRecord(entry.data)) continue;
        const patch: SessionVerifierOverrides = {};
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
        state = mergeSessionVerifierOverrides(state, patch);
    }
    return state;
}

export function resolveEffectiveVerifierOverrides(
    getFlagValue: (name: string) => boolean | string | undefined,
    sessionOverrides: SessionVerifierOverrides = {},
    env: Readonly<Record<string, string | undefined>> = process.env,
): VerifierModelOverrides {
    const flagModel = getFlagValue(VERIFIER_MODEL_FLAG);
    const flagThinking = getFlagValue(VERIFIER_THINKING_FLAG);

    let modelPattern: string | undefined;
    if (sessionOverrides.modelPattern === null) {
        modelPattern = undefined;
    } else if (sessionOverrides.modelPattern !== undefined) {
        modelPattern = sessionOverrides.modelPattern.trim() || undefined;
    } else {
        modelPattern =
            (typeof flagModel === "string" ? flagModel.trim() : "") || env[VERIFIER_MODEL_ENV]?.trim() || undefined;
    }

    let thinkingLevel: string | undefined;
    if (sessionOverrides.thinkingLevel === null) {
        thinkingLevel = undefined;
    } else if (sessionOverrides.thinkingLevel !== undefined) {
        thinkingLevel = sessionOverrides.thinkingLevel;
    } else {
        thinkingLevel =
            (typeof flagThinking === "string" ? flagThinking.trim() : "") ||
            env[VERIFIER_THINKING_ENV]?.trim() ||
            undefined;
    }

    return {
        ...(modelPattern !== undefined ? { modelPattern } : {}),
        ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    };
}

export function formatIdleLeadStatus(overrides: VerifierModelOverrides): string {
    const modelPattern = overrides.modelPattern?.trim();
    const thinkingLevel = overrides.thinkingLevel?.trim();
    if (modelPattern && thinkingLevel) {
        return `coo: lead (verifier: ${stripThinkingSuffix(modelPattern)}:${thinkingLevel})`;
    }
    if (modelPattern) {
        return `coo: lead (verifier: ${modelPattern})`;
    }
    if (thinkingLevel) {
        return `coo: lead (verifier thinking: ${thinkingLevel})`;
    }
    return "coo: lead";
}
