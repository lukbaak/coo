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
    verifierToolSetErrorMessage,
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
const TOOL_SET_ERROR_MESSAGE = "Verifier session did not activate the expected verification tool set.";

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

function makeToolCallOutcome(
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

describe("verifierToolSetErrorMessage", () => {
    it("accepts the expected Verifier tool set and extra forwarded tools", () => {
        expect(verifierToolSetErrorMessage(VERIFIER_TOOLS)).toBeUndefined();
        expect(
            verifierToolSetErrorMessage([...VERIFIER_TOOLS, "web_search", "web_fetch", "mcp__docs__search"]),
        ).toBeUndefined();
    });

    it("requires every expected Verifier tool", () => {
        for (const tool of VERIFIER_TOOLS) {
            expect(verifierToolSetErrorMessage(VERIFIER_TOOLS.filter((name) => name !== tool))).toBe(
                TOOL_SET_ERROR_MESSAGE,
            );
        }
    });

    it("rejects denied tools", () => {
        for (const tool of ["powershell", "coo_start_task", "coo_followup_task"]) {
            expect(verifierToolSetErrorMessage([...VERIFIER_TOOLS, tool])).toBe(TOOL_SET_ERROR_MESSAGE);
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
        const toolContext = makeToolContext(callableTools);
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
            getActiveToolContext: () => toolContext,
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

    it("preserves metadata from the tool context and getAllTools()", () => {
        const outputSchema = Type.Object({ ok: Type.Boolean() });
        const toolInfoOutputSchema = Type.Object({ items: Type.Array(Type.String()) });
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
        const toolContext = makeToolContext([searchTool, mcpTool]);
        const source: LeadToolsSource = {
            getActiveTools: () => ["web_search", "mcp__docs__query"],
            getAllTools: () => [
                makeToolInfo("web_search", {
                    promptGuidelines: ["Prefer concise queries."],
                    annotations: { openWorldHint: true },
                }),
                makeToolInfo("mcp__docs__query", {
                    outputSchema: toolInfoOutputSchema,
                    namespace: { name: "mcp__docs", aliases: ["docs"], description: "Docs server" },
                    annotations: { readOnlyHint: true },
                }),
            ],
            getActiveToolContext: () => toolContext,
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
            outputSchema: toolInfoOutputSchema,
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
        const toolContext = makeToolContext([tool], executeTool);
        const proxy = createForwardedToolDefinition(tool, undefined, () => toolContext);
        const abortController = new AbortController();
        const onUpdate = (partial: AgentToolResult<unknown>) => updates.push(partial);

        const proxyResult = await proxy.execute(
            "sub-call-1",
            { query: "pi agent" },
            abortController.signal,
            onUpdate,
            {} as ExtensionToolContext,
        );

        expect(executeTool).toHaveBeenCalledWith(
            "web_search",
            { query: "pi agent" },
            { signal: abortController.signal, onUpdate },
        );
        expect(updates).toEqual([
            { content: [{ type: "text", text: "Searching..." }], details: { phase: "running" } },
        ]);
        expect(proxyResult).toEqual({
            content: [{ type: "text", text: "Result 1" }],
            details: { count: 1 },
            structuredContent: { results: ["https://example.com"] },
        });
        expect("usage" in proxyResult).toBe(false);
        expect("terminate" in proxyResult).toBe(false);
        expect("isError" in proxyResult).toBe(false);
    });

    it("propagates isError: true even when outcome.result.isError is undefined, and respects afterToolCall overrides", () => {
        const thrownOutcome = makeToolCallOutcome(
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

        const emptyErrorOutcome = makeToolCallOutcome(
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

        const clearedErrorOutcome = makeToolCallOutcome(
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
        const toolContext = makeToolContext([tool], executeTool);
        const proxy = createForwardedToolDefinition(tool, undefined, () => toolContext);
        const abortController = new AbortController();
        abortController.abort();

        const proxyResult = await proxy.execute(
            "sub-call-1",
            { query: "aborted" },
            abortController.signal,
            undefined,
            {} as ExtensionToolContext,
        );

        expect(executeTool).not.toHaveBeenCalled();
        expect(proxyResult).toEqual({
            content: [{ type: "text", text: "Operation aborted" }],
            details: {},
            isError: true,
        });
    });

    it("rejects when no active delegation context is bound and follows context updates across follow-ups", async () => {
        const executeStart = vi.fn(async (name: string) =>
            makeToolCallOutcome(name, { content: [{ type: "text", text: "from start" }], details: { call: 1 } }, false),
        );
        const executeFollowup = vi.fn(async (name: string) =>
            makeToolCallOutcome(name, { content: [{ type: "text", text: "from followup" }], details: { call: 2 } }, false),
        );
        const tool = makeCallableTool("web_search");
        const startToolContext = makeToolContext([tool], executeStart);
        const followupToolContext = makeToolContext([tool], executeFollowup);
        const activeToolContextRef: { current: ExtensionToolContext | undefined } = { current: startToolContext };

        const proxy = createForwardedToolDefinition(tool, undefined, () => activeToolContextRef.current);

        const first = await proxy.execute("1", { query: "q1" }, undefined, undefined, {} as ExtensionToolContext);
        expect(first.details).toEqual({ call: 1 });
        expect(executeStart).toHaveBeenCalledTimes(1);

        activeToolContextRef.current = undefined;
        await expect(
            proxy.execute("2", { query: "q2" }, undefined, undefined, {} as ExtensionToolContext),
        ).rejects.toThrow('Forwarded tool "web_search" cannot run without an active coo delegation context.');

        activeToolContextRef.current = followupToolContext;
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
                    return makeToolCallOutcome(
                        name,
                        { content: [{ type: "text", text: "HTTP 404" }], details: { status: 404 } },
                        true,
                    );
                }
                return makeToolCallOutcome(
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
                makeToolCallOutcome(
                    name,
                    {
                        content: [{ type: "text", text: `followup:${JSON.stringify(args)}` }],
                        details: { from: "followup" },
                    },
                    false,
                ),
        );

        const startToolContext = makeToolContext([searchTool, fetchTool], startExecuteTool);
        const followupToolContext = makeToolContext([searchTool, fetchTool], followupExecuteTool);
        const activeToolContextRef: { current: ExtensionToolContext | undefined } = { current: startToolContext };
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
            getActiveToolContext: () => activeToolContextRef.current,
        };

        const modelRuntime = await ModelRuntime.create({ allowModelNetwork: false });
        const hostConfig = {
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

        const workerSession = await createSubagentSession(hostConfig, {
            label: "Worker",
            systemPrompt: WORKER_SYSTEM_PROMPT,
            excludeTools: ["coo_start_task", "coo_followup_task", "powershell", "submit_verdict"],
        });
        const verifierSession = await createSubagentSession(hostConfig, {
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
            expect(verifierToolSetErrorMessage(verifierTools)).toBeUndefined();
            expect(verifierTools).toEqual(expect.arrayContaining(["web_search", "web_fetch", "submit_verdict"]));
            expect(verifierTools).not.toContain("coo_start_task");
            expect(verifierTools).not.toContain("coo_followup_task");
            expect(verifierTools).not.toContain("powershell");

            expect(workerSession.resourceLoader.getExtensions().extensions).toHaveLength(1);
            expect(verifierSession.resourceLoader.getExtensions().extensions).toHaveLength(1);

            const workerSearchTool = workerSession.agent.state.tools.find((tool) => tool.name === "web_search");
            const verifierFetchTool = verifierSession.agent.state.tools.find((tool) => tool.name === "web_fetch");
            expect(workerSearchTool).toBeDefined();
            expect(verifierFetchTool).toBeDefined();

            const searchResult = await workerSearchTool!.execute("w-1", { query: "vitest" });
            expect(searchResult).toEqual({
                content: [{ type: "text", text: 'start:{"query":"vitest"}' }],
                details: { from: "start" },
            });

            const fetchResult = await verifierFetchTool!.execute("v-1", { url: "https://example.com" });
            expect(fetchResult).toEqual({
                content: [{ type: "text", text: "HTTP 404" }],
                details: { status: 404 },
                isError: true,
            });

            activeToolContextRef.current = followupToolContext;
            const followupSearchResult = await workerSearchTool!.execute("w-2", { query: "follow up" });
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
