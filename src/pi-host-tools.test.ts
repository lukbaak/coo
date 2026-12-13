import {
    ModelRuntime,
    type AgentToolResult,
    type ExtensionToolContext,
    type ToolDefinition,
    type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import {
    createForwardedToolDefinition,
    createForwardedTools,
    createSubagentSession,
    toForwardedToolResult,
    verifierToolSetError,
    type CallableTool,
    type LeadToolsSource,
    type ToolCallOutcome,
} from "./pi-host.ts";
import { VERIFIER_SYSTEM_PROMPT, WORKER_SYSTEM_PROMPT } from "./prompts.ts";

const VERIFIER_TOOLS = [
    "read",
    "write",
    "edit",
    "bash",
    "grep",
    "find",
    "ls",
    "submit_verdict",
];
const TOOL_SET_ERROR = "Verifier session did not activate the expected verification tool set.";

function makeCallableTool(
    name: string,
    overrides: Partial<CallableTool> = {},
): CallableTool {
    return {
        name,
        label: overrides.label ?? name,
        description: overrides.description ?? `Description for ${name}`,
        parameters:
            overrides.parameters ??
            Type.Object({
                query: Type.String(),
            }),
        execute: vi.fn(async () => ({
            content: [{ type: "text" as const, text: `ran ${name}` }],
            details: {},
        })),
        ...overrides,
    };
}

function makeToolInfo(
    name: string,
    overrides: Partial<ToolInfo> & { outputSchema?: unknown } = {},
): ToolInfo {
    return {
        name,
        description: `Description for ${name}`,
        parameters: Type.Object({ query: Type.String() }),
        exposure: "direct",
        sourceInfo: {
            path: `<test:${name}>`,
            source: "extension",
            scope: "temporary",
            origin: "top-level",
        },
        ...overrides,
    } as ToolInfo;
}

function makeToolContext(
    tools: CallableTool[],
    executeTool: ExtensionToolContext["executeTool"] = vi.fn(async (name, args) => ({
        toolCall: {
            type: "toolCall" as const,
            id: "lead-1/1",
            name,
            arguments: (args ?? {}) as ToolCallOutcome["toolCall"]["arguments"],
        },
        result: { content: [{ type: "text" as const, text: `ok:${name}` }], details: { name } },
        isError: false,
    })),
): ExtensionToolContext {
    return {
        tools,
        executeTool,
    } as unknown as ExtensionToolContext;
}

function makeOutcome(
    name: string,
    result: AgentToolResult<unknown>,
    isError: boolean,
): ToolCallOutcome {
    return {
        toolCall: { type: "toolCall", id: "lead-1/1", name, arguments: {} },
        result,
        isError,
    };
}

describe("verifierToolSetError", () => {
    it("accepts the expected Verifier tool set and extra forwarded tools", () => {
        expect(verifierToolSetError(VERIFIER_TOOLS)).toBeUndefined();
        expect(
            verifierToolSetError([...VERIFIER_TOOLS, "web_search", "web_fetch", "mcp__docs__search"]),
        ).toBeUndefined();
    });

    it("requires every expected Verifier tool", () => {
        for (const tool of VERIFIER_TOOLS) {
            expect(verifierToolSetError(VERIFIER_TOOLS.filter((name) => name !== tool))).toBe(
                TOOL_SET_ERROR,
            );
        }
    });

    it("rejects denied tools", () => {
        for (const tool of ["powershell", "coo_start_task", "coo_followup_task"]) {
            expect(verifierToolSetError([...VERIFIER_TOOLS, tool])).toBe(TOOL_SET_ERROR);
        }
    });
});

describe("createForwardedTools", () => {
    it("excludes built-ins, coo/internal tools, inactive tools, uncallable tools, excludeTools, and existingToolNames", () => {
        const callableTools = [
            makeCallableTool("read"),
            makeCallableTool("write"),
            makeCallableTool("edit"),
            makeCallableTool("bash"),
            makeCallableTool("grep"),
            makeCallableTool("find"),
            makeCallableTool("ls"),
            makeCallableTool("powershell"),
            makeCallableTool("coo_start_task"),
            makeCallableTool("coo_followup_task"),
            makeCallableTool("submit_verdict"),
            makeCallableTool("web_search", { label: "Web Search" }),
            makeCallableTool("web_fetch", { label: "Web Fetch" }),
            makeCallableTool("web_search", { label: "Duplicate Web Search" }),
            makeCallableTool("mcp__docs__search", { label: "docs/search" }),
            makeCallableTool("mcp__secret__delete", { label: "secret/delete" }),
            makeCallableTool("deferred_inactive"),
            makeCallableTool("already_present"),
        ];
        const ctx = makeToolContext(callableTools);
        const source: LeadToolsSource = {
            getActiveTools: () => [
                "read",
                "write",
                "edit",
                "bash",
                "grep",
                "find",
                "ls",
                "powershell",
                "coo_start_task",
                "coo_followup_task",
                "submit_verdict",
                "web_search",
                "web_fetch",
                "mcp__docs__search",
                "mcp__secret__delete",
                "already_present",
                "model_only_active",
            ],
            getAllTools: () => [
                makeToolInfo("web_search"),
                makeToolInfo("web_fetch", { annotations: { readOnlyHint: false } }),
                makeToolInfo("mcp__docs__search", { annotations: { readOnlyHint: true } }),
                makeToolInfo("model_only_active", { exposure: "model-only" }),
            ],
            getActiveToolContext: () => ctx,
        };

        const forwarded = createForwardedTools(source, {
            excludeTools: ["mcp__secret__*"],
            existingToolNames: ["already_present"],
        });

        expect(forwarded.map((tool) => tool.name)).toEqual([
            "web_search",
            "web_fetch",
            "mcp__docs__search",
        ]);
        expect(forwarded[0]?.label).toBe("Web Search");
    });

    it("preserves metadata from ctx.tools and getAllTools()", () => {
        const outputSchema = Type.Object({ ok: Type.Boolean() });
        const infoOutputSchema = Type.Object({ items: Type.Array(Type.String()) });
        const prepareArguments = (args: unknown) => args as Record<string, unknown>;
        const searchTool = makeCallableTool("web_search", {
            label: "Web Search",
            description: "Search the web.",
            outputSchema,
            constrainedSampling: { type: "json_schema", strict: "prefer" },
            prepareArguments,
            executionMode: "parallel",
        });
        const mcpTool = makeCallableTool("mcp__docs__query", {
            label: "",
            description: "Query docs.",
        });
        const ctx = makeToolContext([searchTool, mcpTool]);
        const source: LeadToolsSource = {
            getActiveTools: () => ["web_search", "mcp__docs__query"],
            getAllTools: () => [
                makeToolInfo("web_search", {
                    promptGuidelines: ["Prefer concise queries."],
                    annotations: { openWorldHint: true },
                }),
                makeToolInfo("mcp__docs__query", {
                    outputSchema: infoOutputSchema,
                    namespace: { name: "mcp__docs", aliases: ["docs"], description: "Docs server" },
                    annotations: { readOnlyHint: true },
                }),
            ],
            getActiveToolContext: () => ctx,
        };

        const forwarded = createForwardedTools(source);
        expect(forwarded).toHaveLength(2);

        expect(forwarded[0]).toMatchObject({
            name: "web_search",
            label: "Web Search",
            description: "Search the web.",
            parameters: searchTool.parameters,
            outputSchema,
            constrainedSampling: { type: "json_schema", strict: "prefer" },
            prepareArguments,
            executionMode: "parallel",
            promptGuidelines: ["Prefer concise queries."],
            annotations: { openWorldHint: true },
        });
        expect(forwarded[1]).toMatchObject({
            name: "mcp__docs__query",
            label: "mcp__docs__query",
            description: "Query docs.",
            outputSchema: infoOutputSchema,
            namespace: { name: "mcp__docs", aliases: ["docs"], description: "Docs server" },
            annotations: { readOnlyHint: true },
        });
    });

    it("returns an empty array when source or active tool context is missing", () => {
        expect(createForwardedTools(undefined)).toEqual([]);
        expect(
            createForwardedTools({
                getActiveTools: () => ["web_search"],
                getAllTools: () => [makeToolInfo("web_search")],
                getActiveToolContext: () => undefined,
            }),
        ).toEqual([]);
    });
});

describe("toForwardedToolResult and createForwardedToolDefinition", () => {
    it("forwards params, signal, and onUpdate, preserves content/details/structuredContent, and omits usage/terminate", async () => {
        const updates: AgentToolResult<unknown>[] = [];
        const executeTool = vi.fn(
            async (
                name: string,
                args: unknown,
                options?: { signal?: AbortSignal; onUpdate?: (partial: AgentToolResult<unknown>) => void },
            ): Promise<ToolCallOutcome> => {
                options?.onUpdate?.({
                    content: [{ type: "text", text: "Searching..." }],
                    details: { phase: "running" },
                });
                return {
                    toolCall: {
                        type: "toolCall",
                        id: "lead-1/1",
                        name,
                        arguments: (args ?? {}) as ToolCallOutcome["toolCall"]["arguments"],
                    },
                    result: {
                        content: [{ type: "text", text: "Result 1" }],
                        details: { count: 1 },
                        structuredContent: { results: ["https://example.com"] },
                        usage: {
                            input: 10,
                            output: 5,
                            cacheRead: 0,
                            cacheWrite: 0,
                            totalTokens: 15,
                            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                        },
                        terminate: true,
                    },
                    isError: false,
                };
            },
        );
        const tool = makeCallableTool("web_search");
        const ctx = makeToolContext([tool], executeTool);
        const proxy = createForwardedToolDefinition(tool, undefined, () => ctx);
        const controller = new AbortController();
        const onUpdate = (partial: AgentToolResult<unknown>) => updates.push(partial);

        const result = await proxy.execute(
            "sub-call-1",
            { query: "pi agent" },
            controller.signal,
            onUpdate,
            {} as ExtensionToolContext,
        );

        expect(executeTool).toHaveBeenCalledWith(
            "web_search",
            { query: "pi agent" },
            { signal: controller.signal, onUpdate },
        );
        expect(updates).toEqual([
            { content: [{ type: "text", text: "Searching..." }], details: { phase: "running" } },
        ]);
        expect(result).toEqual({
            content: [{ type: "text", text: "Result 1" }],
            details: { count: 1 },
            structuredContent: { results: ["https://example.com"] },
        });
        expect("usage" in result).toBe(false);
        expect("terminate" in result).toBe(false);
        expect("isError" in result).toBe(false);
    });

    it("propagates isError: true even when outcome.result.isError is undefined, and respects afterToolCall overrides", () => {
        const thrownOutcome = makeOutcome(
            "web_search",
            {
                content: [{ type: "text", text: "DeepSeek API key not found." }],
                details: {},
            },
            true,
        );
        expect(toForwardedToolResult("web_search", thrownOutcome)).toEqual({
            content: [{ type: "text", text: "DeepSeek API key not found." }],
            details: {},
            isError: true,
        });

        const emptyErrorOutcome = makeOutcome(
            "web_fetch",
            {
                content: [],
                details: { status: 500 },
                structuredContent: { ok: false },
            },
            true,
        );
        expect(toForwardedToolResult("web_fetch", emptyErrorOutcome)).toEqual({
            content: [{ type: "text", text: 'Tool "web_fetch" failed.' }],
            details: { status: 500 },
            structuredContent: { ok: false },
            isError: true,
        });

        const clearedErrorOutcome = makeOutcome(
            "web_search",
            {
                content: [{ type: "text", text: "Recovered by hook" }],
                details: { recovered: true },
                isError: true,
            },
            false,
        );
        expect(toForwardedToolResult("web_search", clearedErrorOutcome)).toEqual({
            content: [{ type: "text", text: "Recovered by hook" }],
            details: { recovered: true },
        });
    });

    it("returns an aborted error without invoking executeTool when signal is already aborted", async () => {
        const executeTool = vi.fn();
        const tool = makeCallableTool("web_search");
        const ctx = makeToolContext([tool], executeTool);
        const proxy = createForwardedToolDefinition(tool, undefined, () => ctx);
        const controller = new AbortController();
        controller.abort();

        const result = await proxy.execute(
            "sub-call-1",
            { query: "aborted" },
            controller.signal,
            undefined,
            {} as ExtensionToolContext,
        );

        expect(executeTool).not.toHaveBeenCalled();
        expect(result).toEqual({
            content: [{ type: "text", text: "Operation aborted" }],
            details: {},
            isError: true,
        });
    });

    it("rejects when no active delegation context is bound and follows context updates across follow-ups", async () => {
        const executeStart = vi.fn(async (name: string) =>
            makeOutcome(name, { content: [{ type: "text", text: "from start" }], details: { call: 1 } }, false),
        );
        const executeFollowup = vi.fn(async (name: string) =>
            makeOutcome(name, { content: [{ type: "text", text: "from followup" }], details: { call: 2 } }, false),
        );
        const tool = makeCallableTool("web_search");
        const startCtx = makeToolContext([tool], executeStart);
        const followupCtx = makeToolContext([tool], executeFollowup);
        const activeCtxRef: { current: ExtensionToolContext | undefined } = { current: startCtx };

        const proxy = createForwardedToolDefinition(tool, undefined, () => activeCtxRef.current);

        const first = await proxy.execute("1", { query: "q1" }, undefined, undefined, {} as ExtensionToolContext);
        expect(first.details).toEqual({ call: 1 });
        expect(executeStart).toHaveBeenCalledTimes(1);

        activeCtxRef.current = undefined;
        await expect(
            proxy.execute("2", { query: "q2" }, undefined, undefined, {} as ExtensionToolContext),
        ).rejects.toThrow('Forwarded tool "web_search" cannot run without an active coo delegation context.');

        activeCtxRef.current = followupCtx;
        const second = await proxy.execute("3", { query: "q3" }, undefined, undefined, {} as ExtensionToolContext);
        expect(second.details).toEqual({ call: 2 });
        expect(executeFollowup).toHaveBeenCalledTimes(1);
    });
});

describe("createSubagentSession tool forwarding integration", () => {
    it("activates forwarded web_search and web_fetch on both Worker and Verifier while keeping noExtensions: true", async () => {
        const searchTool = makeCallableTool("web_search", {
            label: "Web Search",
            description: "Search the live web.",
            parameters: Type.Object({ query: Type.String() }, { additionalProperties: false }),
        });
        const fetchTool = makeCallableTool("web_fetch", {
            label: "Web Fetch",
            description: "Fetch a web page.",
            parameters: Type.Object({ url: Type.String() }, { additionalProperties: false }),
        });

        const startExecuteTool = vi.fn(
            async (name: string, args: unknown): Promise<ToolCallOutcome> => {
                if (name === "web_fetch") {
                    return makeOutcome(
                        name,
                        { content: [{ type: "text", text: "HTTP 404" }], details: { status: 404 } },
                        true,
                    );
                }
                return makeOutcome(
                    name,
                    {
                        content: [{ type: "text", text: `start:${JSON.stringify(args)}` }],
                        details: { from: "start" },
                    },
                    false,
                );
            },
        );
        const followupExecuteTool = vi.fn(
            async (name: string, args: unknown): Promise<ToolCallOutcome> =>
                makeOutcome(
                    name,
                    {
                        content: [{ type: "text", text: `followup:${JSON.stringify(args)}` }],
                        details: { from: "followup" },
                    },
                    false,
                ),
        );

        const startCtx = makeToolContext([searchTool, fetchTool], startExecuteTool);
        const followupCtx = makeToolContext([searchTool, fetchTool], followupExecuteTool);
        const activeCtxRef: { current: ExtensionToolContext | undefined } = { current: startCtx };
        const leadTools: LeadToolsSource = {
            getActiveTools: () => [
                "read",
                "write",
                "edit",
                "bash",
                "grep",
                "find",
                "ls",
                "coo_start_task",
                "coo_followup_task",
                "web_search",
                "web_fetch",
            ],
            getAllTools: () => [makeToolInfo("web_search"), makeToolInfo("web_fetch")],
            getActiveToolContext: () => activeCtxRef.current,
        };

        const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
        const config = {
            cwd: process.cwd(),
            model: undefined,
            thinkingLevel: "off" as const,
            modelRuntime,
            projectTrusted: false,
            onWarning: () => {},
            leadTools,
        };

        const submitVerdictTool: ToolDefinition = {
            name: "submit_verdict",
            label: "Submit Verification Report",
            description: "Submit verdict",
            parameters: Type.Object({ verdict: Type.String(), report: Type.String() }),
            async execute() {
                return { content: [{ type: "text", text: "ok" }], details: {} };
            },
        };

        const workerSession = await createSubagentSession(config, {
            label: "Worker",
            systemPrompt: WORKER_SYSTEM_PROMPT,
            excludeTools: ["coo_start_task", "coo_followup_task", "powershell", "submit_verdict"],
        });
        const verifierSession = await createSubagentSession(config, {
            label: "Verifier",
            systemPrompt: VERIFIER_SYSTEM_PROMPT,
            excludeTools: ["coo_start_task", "coo_followup_task", "powershell"],
            extraTools: [submitVerdictTool],
        });

        try {
            const workerTools = workerSession.getActiveToolNames();
            expect(workerTools).toEqual(
                expect.arrayContaining([
                    "read",
                    "write",
                    "edit",
                    "bash",
                    "grep",
                    "find",
                    "ls",
                    "web_search",
                    "web_fetch",
                ]),
            );
            expect(workerTools).not.toContain("coo_start_task");
            expect(workerTools).not.toContain("coo_followup_task");
            expect(workerTools).not.toContain("powershell");
            expect(workerTools).not.toContain("submit_verdict");

            const verifierTools = verifierSession.getActiveToolNames();
            expect(verifierToolSetError(verifierTools)).toBeUndefined();
            expect(verifierTools).toEqual(expect.arrayContaining(["web_search", "web_fetch", "submit_verdict"]));
            expect(verifierTools).not.toContain("coo_start_task");
            expect(verifierTools).not.toContain("coo_followup_task");
            expect(verifierTools).not.toContain("powershell");

            // Confirm noExtensions: true stayed intact (only the single inline factory is loaded).
            expect(workerSession.resourceLoader.getExtensions().extensions).toHaveLength(1);
            expect(verifierSession.resourceLoader.getExtensions().extensions).toHaveLength(1);

            const workerSearch = workerSession.agent.state.tools.find((t) => t.name === "web_search");
            const verifierFetch = verifierSession.agent.state.tools.find((t) => t.name === "web_fetch");
            expect(workerSearch).toBeDefined();
            expect(verifierFetch).toBeDefined();

            const searchResult = await workerSearch!.execute("w-1", { query: "vitest" });
            expect(searchResult).toEqual({
                content: [{ type: "text", text: 'start:{"query":"vitest"}' }],
                details: { from: "start" },
            });

            const fetchResult = await verifierFetch!.execute("v-1", { url: "https://example.com" });
            expect(fetchResult).toEqual({
                content: [{ type: "text", text: "HTTP 404" }],
                details: { status: 404 },
                isError: true,
            });

            // Simulate coo_followup_task updating the active context for the warm Worker.
            activeCtxRef.current = followupCtx;
            const followupSearchResult = await workerSearch!.execute("w-2", { query: "follow up" });
            expect(followupSearchResult).toEqual({
                content: [{ type: "text", text: 'followup:{"query":"follow up"}' }],
                details: { from: "followup" },
            });
            expect(followupExecuteTool).toHaveBeenCalledTimes(1);
        } finally {
            workerSession.dispose();
            verifierSession.dispose();
        }
    });
});
