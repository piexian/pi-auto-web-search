import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, validateToolArguments, type JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext, Theme } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/web-search.ts";
import { instanceRows } from "../src/settings-ui.ts";
import { createFetchTool, createMapTool, createSearchCommand, createSearchTool, SearchRuntime, statusText } from "../src/tools.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = {};

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const TOOL_CONTEXT = { cwd: process.cwd() } as unknown as ExtensionToolContext;

interface Harness {
	dir: string;
	configPath: string;
	runtime: SearchRuntime;
}

function harness(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-tools-"));
	const configPath = join(dir, "search.json");
	writeFileSync(configPath, `${JSON.stringify({ instances, ...extra }, null, 2)}\n`, "utf8");
	return { dir, configPath, runtime: new SearchRuntime({ configPath, env: ENV }) };
}

function anysearchInstance(id: string, base: string): Record<string, unknown> {
	return { id, preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] };
}

function firecrawlInstance(id: string, base: string): Record<string, unknown> {
	return { id, preset: "firecrawl", mode: "sdk", baseUrl: base, keys: ["key-a"] };
}

function tavilyInstance(id: string, base: string): Record<string, unknown> {
	return { id, preset: "tavily", mode: "sdk", baseUrl: base, keys: ["key-a"] };
}

function searchBody(results: { title: string; url: string; snippet?: string; content?: string }[]): unknown {
	return { code: 0, message: "ok", data: { results } };
}

function extractBody(title: string, content: string): unknown {
	return { code: 0, message: "ok", data: { title, content } };
}

function renderOptions(expanded: boolean) {
	return { expanded, isPartial: false };
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	const first = content[0];
	return first?.type === "text" ? first.text ?? "" : "";
}

function render(component: { render(width: number): readonly string[] }): string {
	return component.render(80).join("\n");
}

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return check();
}

test("扩展注册三个工具与 /search 命令", () => {
	const tools: string[] = [];
	const commands: string[] = [];
	const fake = {
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		registerCommand: (name: string) => commands.push(name),
	} as unknown as ExtensionAPI;

	extension(fake);

	assert.deepEqual(tools, ["web-search", "web-fetch", "web-map"]);
	assert.deepEqual(commands, ["search"]);
});

test("工具参数按计划暴露必填项与 limit 范围", () => {
	const runtime = new SearchRuntime({ configPath: join(tmpdir(), "unused-search.json"), env: ENV });
	const search = createSearchTool(runtime);
	const fetch = createFetchTool(runtime);
	const map = createMapTool(runtime);
	const searchSchema = search.parameters as {
		required: string[];
		properties: Record<string, { type?: string; minimum?: number; maximum?: number; enum?: readonly string[] }>;
	};
	const fetchSchema = fetch.parameters as { required: string[]; properties: Record<string, unknown> };
	const mapSchema = map.parameters as {
		required: string[];
		properties: Record<string, { type?: string; minimum?: number; maximum?: number }>;
	};

	assert.deepEqual(searchSchema.required, ["query"]);
	assert.deepEqual(fetchSchema.required, ["url"]);
	assert.deepEqual(mapSchema.required, ["url"]);
	assert.equal(searchSchema.properties.limit?.minimum, 1);
	assert.equal(searchSchema.properties.limit?.maximum, 20);
	assert.equal(mapSchema.properties.limit?.minimum, 1);
	assert.equal(mapSchema.properties.limit?.maximum, 100);
	assert.equal("xSearch" in searchSchema.properties, false);
	assert.deepEqual(searchSchema.properties.sourceMode?.enum, ["public", "authoritative", "mixed"]);
	assert.deepEqual(searchSchema.properties.topic?.enum, ["general", "news"]);
	assert.equal(searchSchema.properties.country?.type, "string");
	const providerDescription = "默认按配置顺序调用；仅在用户点名供应商时传其 preset ID";
	const providerGuideline = "Omit provider by default. Set it only when the user explicitly names a provider.";
	for (const tool of [search, fetch, map]) {
		const parameter = tool.parameters.properties.provider as {
			type?: string;
			enum?: readonly string[];
			description?: string;
		};
		assert.equal(parameter.type, "string");
		assert.equal("enum" in parameter, false);
		assert.equal(parameter.description, providerDescription);
		assert.ok(tool.promptGuidelines?.includes(providerGuideline));
		assert.equal("instance" in tool.parameters.properties, false);
		assert.equal("chain" in tool.parameters.properties, false);
	}
	// 缓存年龄由插件固定，agent 不能通过工具参数调整。
	for (const name of ["maxAgeHours", "max_age_hours", "maxAge", "live", "livecrawl"]) {
		assert.equal(name in searchSchema.properties, false, `web-search 不应暴露 ${name}`);
	}
	for (const name of ["max_depth", "max_breadth", "timeout", "sitemap", "extract_depth"]) {
		assert.equal(name in mapSchema.properties, false, `web-map 不应暴露 ${name}`);
	}
	assert.ok(search.outputSchema, "web-search 应声明 outputSchema");
	assert.ok(fetch.outputSchema, "web-fetch 应声明 outputSchema");
	assert.ok(map.outputSchema, "web-map 应声明 outputSchema");
	// outputSchema 同时覆盖成功结构与失败尝试链，避免 codemode 调用方拿到的错误结构与声明脱节。
	for (const [label, schema] of [
		["web-search", search.outputSchema],
		["web-fetch", fetch.outputSchema],
		["web-map", map.outputSchema],
	] as const) {
		const variants = (schema as { anyOf?: { properties?: Record<string, unknown> }[] }).anyOf;
		assert.equal(variants?.length, 2, `${label} outputSchema 应包含成功与失败两个分支`);
		assert.ok(variants?.[0]?.properties && "providerUsed" in variants[0].properties, `${label} 成功分支应声明 providerUsed`);
		assert.ok(variants?.[1]?.properties && "attempts" in variants[1].properties, `${label} 失败分支应声明 attempts`);
		assert.ok(variants?.[1]?.properties && "unattempted" in variants[1].properties, `${label} 失败分支应声明 unattempted`);
		assert.doesNotMatch(JSON.stringify(schema), /"instance"|"message"|"diagnostics"/, label);
	}
});

test("真实本地服务上搜索返回统一结果与渲染摘要", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, searchBody([
			{ title: "Pi 文档", url: "https://example.com/pi", snippet: "pi 的扩展说明" },
			{ title: "第二条", url: "https://example.com/two", snippet: "第二段摘要" },
		])),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createSearchTool(runtime);
	const result = await tool.execute("call-1", { query: "pi 扩展", limit: 2 }, undefined, undefined, TOOL_CONTEXT);

	assert.equal(result.isError, undefined);
	assert.match(textOf(result.content), /供应商 anysearch/);
	assert.match(textOf(result.content), /https:\/\/example\.com\/pi/);
	assert.equal(result.details.instance, "main");
	assert.equal(result.details.providerUsed, "anysearch");
	assert.equal(result.details.count, 2);
	assert.equal(result.details.degraded, false);
	assert.ok(result.details.elapsedMs >= 0);
	const structured = result.structuredContent as {
		results: { url: string; providerUsed: string }[];
	};
	assert.equal(structured.results[0]?.url, "https://example.com/pi");
	assert.equal(Object.hasOwn(structured.results[0]!, "instance"), false);
	assert.doesNotMatch(JSON.stringify([result.content, structured]), /main/);
	assert.equal(structured.results[0]?.providerUsed, "anysearch");

	const summary = render(tool.renderResult!(result, renderOptions(false), theme, {} as never));
	assert.match(summary, /main/);
	assert.match(summary, /anysearch/);
	assert.match(summary, /2 条/);
	assert.match(summary, /ms|s/);

	const expanded = render(tool.renderResult!(result, renderOptions(true), theme, {} as never));
	assert.match(expanded, /Pi 文档/);
});

test("旧路由参数在 pi 校验、codemode 的嵌套调用和直接 execute 时都不能触发请求", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { results: [] }));
	t.after(() => server.close());
	const { dir, runtime } = harness([tavilyInstance("custom-id", server.base)]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	for (const [tool, input] of [
		[createSearchTool(runtime), { query: "q" }],
		[createFetchTool(runtime), { url: "https://example.com/" }],
		[createMapTool(runtime), { url: "https://example.com/" }],
	] as const) {
		const invalid: JsonObject[] = [
			{ instance: "custom-id" }, { chain: ["custom-id"] }, { provider: "tavily", instance: null },
			{ provider: null }, { provider: "custom-id" },
			{ unexpected: "/private/credentials.json" },
		];
		if (tool.name !== "web-search") invalid.push({ provider: "xai" });
		if (tool.name === "web-map") invalid.push({ provider: "exa" });
		for (const route of invalid) {
			const call = fauxToolCall(tool.name, { ...input, ...route });
			if ("chain" in route || "instance" in route) {
				assert.throws(() => validateToolArguments(tool, call), /instance|chain/);
			}
			const nested = await runToolCall(call, {
				tools: [{ ...tool, execute: (id, args, signal) => tool.execute(id, args, signal, undefined, TOOL_CONTEXT) }],
				context: { messages: [] }, assistantMessage: fauxAssistantMessage(call),
			});
			assert.equal(nested.isError, true);
			assert.match(textOf(nested.result.content), /参数错误/);
			const direct = await tool.execute(call.id, call.arguments as never, undefined, undefined, TOOL_CONTEXT);
			assert.equal(direct.isError, true);
			assert.deepEqual((direct.structuredContent as JsonObject).attempts, []);
			assert.match(textOf(direct.content), /参数错误/);
			assert.doesNotMatch(textOf(nested.result.content), /custom-id|private\/credentials/);
			assert.doesNotMatch(JSON.stringify(direct.structuredContent), /custom-id|private\/credentials/);
		}
	}
	assert.equal(server.requests.length, 0);
});

test("点名供应商后只在有效搜索链上按配置顺序切换同供应商实例", async (t) => {
	const server = await startMockServer((request, response) => {
		if (request.path === "/second/search") return sendJson(response, 200, { results: [] });
		sendJson(response, 500, { detail: "down" });
	});
	t.after(() => server.close());
	const instances = [
		tavilyInstance("outside", `${server.base}/outside`),
		tavilyInstance("second", `${server.base}/second`),
		anysearchInstance("tavily", `${server.base}/different-provider`),
		tavilyInstance("first", `${server.base}/first`),
		{ ...tavilyInstance("disabled", `${server.base}/disabled`), enabled: false },
	];
	const defaultChain = ["tavily", "disabled", "first", "second"];
	for (const enabled of [true, false]) {
		const { dir, runtime } = harness(instances, { defaultChain, failover: { enabled } });
		t.after(() => rmSync(dir, { recursive: true, force: true }));
		const tool = createSearchTool(runtime);
		const params = { query: "q", provider: "tavily" } as const;
		const before = server.requests.length;
		const result = await tool.execute("id", params, undefined, undefined, TOOL_CONTEXT);
		const paths = server.requests.slice(before).map((request) => request.path);
		if (enabled) {
			assert.deepEqual(paths, ["/first/search", "/second/search"]);
			assert.equal(result.details.instance, "second");
			assert.equal(result.details.degraded, true);
		} else {
			assert.deepEqual(paths, ["/first/search"]);
			assert.equal(result.isError, true);
			assert.deepEqual((result.structuredContent as JsonObject).unattempted, [{ provider: "tavily" }]);
		}
	}
});

test("搜索用搜索链，抓取和站点地图用抓取链；没有匹配或能力不足时不跨供应商", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 500, { detail: "unexpected" }));
	t.after(() => server.close());
	const { dir, runtime } = harness([
		tavilyInstance("tv", server.base), firecrawlInstance("fc", server.base),
	], { defaultChain: ["fc"], fetchChain: ["tv"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const url = "https://example.com/";
	const search = createSearchTool(runtime);
	const fetch = createFetchTool(runtime);
	const map = createMapTool(runtime);
	for (const [result, reason] of [
		[await search.execute("id", { query: "q", provider: "tavily" }, undefined, undefined, TOOL_CONTEXT), /web-search.*tavily/],
		[await search.execute("id", { query: "q", provider: "anysearch" }, undefined, undefined, TOOL_CONTEXT), /web-search.*anysearch/],
		[await fetch.execute("id", { url, provider: "firecrawl" }, undefined, undefined, TOOL_CONTEXT), /web-fetch.*firecrawl/],
		[await map.execute("id", { url, provider: "firecrawl" }, undefined, undefined, TOOL_CONTEXT), /web-map.*firecrawl/],
		[await fetch.execute("id", { url, provider: "tavily", format: "html" }, undefined, undefined, TOOL_CONTEXT), /web-fetch.*tavily.*不支持 html/],
	] as const) {
		assert.equal(result.isError, true);
		assert.match(textOf(result.content), reason);
		assert.deepEqual((result.structuredContent as JsonObject).attempts, []);
	}
	assert.equal(server.requests.length, 0);
});

test("链上首实例失败后换下一个并标记降级", async (t) => {
	const down = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	const up = await startMockServer((_request, response) =>
		sendJson(response, 200, searchBody([{ title: "ok", url: "https://example.com/ok" }])),
	);
	t.after(() => down.close());
	t.after(() => up.close());
	const { dir, runtime } = harness([anysearchInstance("a", down.base), anysearchInstance("b", up.base)], {
		defaultChain: ["a", "b"],
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createSearchTool(runtime);
	const result = await tool.execute("call-1", { query: "q" }, undefined, undefined, TOOL_CONTEXT);

	assert.equal(result.details.instance, "b");
	assert.equal(result.details.providerUsed, "anysearch");
	assert.equal(result.details.degraded, true);
	assert.match(textOf(result.content), /已切换/);
	assert.match(render(tool.renderResult!(result, renderOptions(false), theme, {} as never)), /已切换/);
});

test("全部实例失败时返回错误与逐项原因，不返回空结果", async (t) => {
	const first = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	const second = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	t.after(() => first.close());
	t.after(() => second.close());
	const { dir, runtime } = harness([anysearchInstance("a", first.base), anysearchInstance("b", second.base)], {
		defaultChain: ["a", "b"],
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createSearchTool(runtime);
	const result = await tool.execute("call-1", { query: "q" }, undefined, undefined, TOOL_CONTEXT);

	assert.equal(result.isError, true);
	assert.equal(result.details.count, 0);
	assert.equal(result.details.providerUsed, "");
	const structured = result.structuredContent as JsonObject;
	assert.deepEqual(structured.attempts, [
		{ provider: "anysearch", code: "server", status: 500 },
		{ provider: "anysearch", code: "server", status: 500 },
	]);
	assert.deepEqual(structured.unattempted, []);
	assert.match(textOf(result.content), /尝试链：anysearch server 500 → anysearch server 500/);
	assert.doesNotMatch(JSON.stringify([result.content, structured]), /boom|实例全部失败|a: server|b: server/);
	assert.match(result.details.error ?? "", /boom/);
	assert.match(render(tool.renderResult!(result, renderOptions(false), theme, {} as never)), /失败/);
});

test("单实例失败与提前终止 failover 都在工具输出保留尝试链与未尝试实例", async (t) => {
	const first = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	const second = await startMockServer((_request, response) =>
		sendJson(response, 200, searchBody([{ title: "unused", url: "https://example.com/unused" }])),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const single = harness([anysearchInstance("only", first.base)]);
	t.after(() => rmSync(single.dir, { recursive: true, force: true }));
	const singleResult = await createSearchTool(single.runtime).execute(
		"call-single",
		{ query: "q" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(singleResult.isError, true);
	const singleStructured = singleResult.structuredContent as JsonObject;
	assert.deepEqual(singleStructured.attempts, [{ provider: "anysearch", code: "server", status: 500 }]);
	assert.deepEqual(singleStructured.unattempted, []);
	assert.match(textOf(singleResult.content), /尝试链：anysearch server 500/);

	const stopped = harness([anysearchInstance("a", first.base), anysearchInstance("b", second.base)], {
		defaultChain: ["a", "b"],
		failover: { enabled: false },
	});
	t.after(() => rmSync(stopped.dir, { recursive: true, force: true }));
	const stoppedResult = await createSearchTool(stopped.runtime).execute(
		"call-stopped",
		{ query: "q" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(stoppedResult.isError, true);
	const stoppedStructured = stoppedResult.structuredContent as JsonObject;
	assert.deepEqual(stoppedStructured.attempts, [{ provider: "anysearch", code: "server", status: 500 }]);
	assert.deepEqual(stoppedStructured.unattempted, [{ provider: "anysearch" }]);
	const tui = render(createSearchTool(stopped.runtime).renderResult!(stoppedResult, renderOptions(true), theme, {} as never));
	assert.equal(tui.match(/boom/g)?.length, 1);
	assert.equal(tui.match(/未尝试：b/g)?.length, 1);
	assert.equal(second.requests.length, 0);
});

test("没有可用实例时提示去 /search 配置", async (t) => {
	const { dir, runtime } = harness([]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const result = await createSearchTool(runtime).execute("call-1", { query: "q" }, undefined, undefined, TOOL_CONTEXT);

	assert.equal(result.isError, true);
	const text = textOf(result.content);
	assert.match(text, /没有可用供应商/);
	// 没有发出请求的配置错误不编造供应商尝试链。
	const structured = result.structuredContent as { error: string; attempts: unknown[]; unattempted: unknown[] };
	assert.deepEqual(structured.attempts, []);
	assert.deepEqual(structured.unattempted, []);
	assert.match(structured.error, /没有可用供应商/);
	assert.match(text, /\/search/);
});

test("取消后请求停止并返回取消提示", async (t) => {
	let closed = false;
	const server = await startMockServer((_request, response) => {
		response.on("close", () => {
			closed = true;
		});
	});
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("slow", server.base)]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const controller = new AbortController();
	const pending = createSearchTool(runtime).execute(
		"call-1",
		{ query: "q" },
		controller.signal,
		undefined,
		TOOL_CONTEXT,
	);
	setTimeout(() => controller.abort(), 50);
	const result = await pending;

	assert.equal(result.isError, true);
	assert.equal(textOf(result.content), "请求已取消");
	const cancelled = result.structuredContent as { attempts: unknown[] };
	assert.deepEqual(cancelled.attempts, []);
	assert.equal(runtime.lastFailure("slow"), undefined);
	assert.equal(server.requests.length, 1);
	assert.equal(await waitFor(() => closed), true);
});

test("抓取返回 markdown 与截断标记", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, extractBody("示例站", "# 标题\n\n正文内容")),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)], { fetchChain: ["main"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createFetchTool(runtime);
	const result = await tool.execute(
		"call-1",
		{ url: "https://example.com/page" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);

	assert.equal(result.isError, undefined);
	assert.equal(result.details.instance, "main");
	assert.equal(result.details.providerUsed, "anysearch");
	assert.match(textOf(result.content), /# 标题/);
	assert.equal(result.details.chars, "# 标题\n\n正文内容".length);
	const structured = result.structuredContent as { format: string; truncated: boolean; providerUsed: string };
	assert.equal(structured.format, "markdown");
	assert.equal(structured.truncated, false);
	assert.equal(structured.providerUsed, "anysearch");
	assert.match(render(tool.renderResult!(result, renderOptions(true), theme, {} as never)), /anysearch/);
	assert.match(render(tool.renderResult!(result, renderOptions(true), theme, {} as never)), /示例站/);
});

test("抓取全部失败时返回带供应商的尝试链", async (t) => {
	const first = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	const second = await startMockServer((_request, response) => sendJson(response, 502, { detail: "bad gateway" }));
	t.after(() => first.close());
	t.after(() => second.close());
	const { dir, runtime } = harness([anysearchInstance("a", first.base), anysearchInstance("b", second.base)], {
		fetchChain: ["a", "b"],
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createFetchTool(runtime);
	const result = await tool.execute(
		"call-1",
		{ url: "https://example.com/page" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);

	assert.equal(result.isError, true);
	assert.equal(result.details.chars, 0);
	assert.equal(result.details.providerUsed, "");
	const structured = result.structuredContent as JsonObject;
	assert.deepEqual(structured.attempts, [
		{ provider: "anysearch", code: "server", status: 500 },
		{ provider: "anysearch", code: "server", status: 502 },
	]);
	assert.deepEqual(structured.unattempted, []);
	assert.match(textOf(result.content), /尝试链：anysearch server 500 → anysearch server 502/);
	assert.match(render(tool.renderResult!(result, renderOptions(false), theme, {} as never)), /失败/);
});

test("抓取 text 格式去掉 markdown 标记", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, extractBody("示例站", "# 标题\n\n**加粗** 与 [链接](https://example.com)")),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)], { fetchChain: ["main"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createFetchTool(runtime);
	const text = await tool.execute(
		"call-1",
		{ url: "https://example.com/page", format: "text" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.doesNotMatch(textOf(text.content), /^# /);
	assert.match(textOf(text.content), /加粗/);
	assert.equal((text.structuredContent as { format: string }).format, "text");
});

test("tavily 抓取 text 时发出官方 format=text", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			results: [{ url: "https://example.com/page", raw_content: "plain body" }],
			failed_results: [],
		}),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([tavilyInstance("tavily", server.base)], { fetchChain: ["tavily"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const text = await createFetchTool(runtime).execute(
		"call-1",
		{ url: "https://example.com/page", format: "text" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(text.isError, undefined);
	assert.deepEqual(server.requests[0]?.json, { urls: ["https://example.com/page"], format: "text" });
	assert.equal((text.structuredContent as { format: string }).format, "text");
});

test("仅 anysearch 时 html 格式明确报错且不发请求", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, extractBody("示例站", "# 标题")),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)], { fetchChain: ["main"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const html = await createFetchTool(runtime).execute(
		"call-1",
		{ url: "https://example.com/page", format: "html" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(html.isError, true);
	assert.match(textOf(html.content), /不支持 html/);
	const rejected = html.structuredContent as { error: string; attempts: unknown[] };
	assert.deepEqual(rejected.attempts, []);
	assert.match(rejected.error, /不支持 html/);
	assert.equal(server.requests.length, 0);
});

test("json 无 schema 时明确报错且不发请求", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, extractBody("示例站", "# 标题")),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)], { fetchChain: ["main"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const json = await createFetchTool(runtime).execute(
		"call-1",
		{ url: "https://example.com/page", format: "json" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(json.isError, true);
	assert.match(textOf(json.content), /format json 需要 schema/);
	assert.equal(server.requests.length, 0);
});

test("schema 配 markdown 时明确报错且不发请求", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, extractBody("示例站", "# 标题")),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)], { fetchChain: ["main"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const result = await createFetchTool(runtime).execute(
		"call-1",
		{ url: "https://example.com/page", format: "markdown", schema: { type: "object" } },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(result.isError, true);
	assert.match(textOf(result.content), /schema 只能与 format=json 一起使用/);
	assert.equal(server.requests.length, 0);
});

test("firecrawl 抓取 html 与带 schema 的 json", async (t) => {
	const extracted = { title: "Example", tags: ["a", "b"] };
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			success: true,
			data: {
				html: "<p>Hello</p>",
				json: extracted,
				metadata: { title: "Example page" },
			},
		}),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([
		firecrawlInstance("primary", `${server.base}/primary`), firecrawlInstance("fetch-only", server.base),
	], { defaultChain: ["primary"], fetchChain: ["fetch-only"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createFetchTool(runtime);
	const html = await tool.execute(
		"call-1",
		{ url: "https://example.com/page", format: "html", provider: "firecrawl" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(html.isError, undefined);
	assert.equal(html.details.instance, "fetch-only");
	assert.equal(server.requests[0]?.path, "/v2/scrape");
	assert.match(textOf(html.content), /<p>Hello<\/p>/);

	const json = await tool.execute(
		"call-2",
		{
			url: "https://example.com/page",
			format: "json",
			schema: { type: "object", properties: { title: { type: "string" } } },
		},
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(json.isError, undefined);
	const structured = json.structuredContent as { format: string; content: string };
	assert.equal(structured.format, "json");
	assert.equal(structured.content, JSON.stringify(extracted));
});

test("web-map 用 firecrawl 返回链接列表", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			success: true,
			links: [
				{ url: "https://example.com/", title: "Home" },
				{ url: "https://example.com/about", title: "About" },
			],
		}),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([
		tavilyInstance("tv", `${server.base}/tv`), firecrawlInstance("fc", server.base),
	], { fetchChain: ["tv", "fc"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createMapTool(runtime);
	const result = await tool.execute(
		"call-1",
		{ url: "https://example.com/", provider: "firecrawl" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);

	assert.equal(result.isError, undefined);
	assert.equal(result.details.instance, "fc");
	assert.deepEqual(server.requests.map((request) => request.path), ["/v2/map"]);
	assert.equal(result.details.providerUsed, "firecrawl");
	assert.equal(result.details.count, 2);
	assert.match(textOf(result.content), /供应商 firecrawl/);
	assert.match(textOf(result.content), /Home/);
	assert.match(textOf(result.content), /https:\/\/example\.com\/about/);
	const structured = result.structuredContent as {
		links: { url: string; title?: string }[];
		providerUsed: string;
	};
	assert.equal(structured.providerUsed, "firecrawl");
	assert.deepEqual(structured.links, [
		{ url: "https://example.com/", title: "Home" },
		{ url: "https://example.com/about", title: "About" },
	]);
	assert.equal(server.requests[0]?.path, "/v2/map");
});

test("三工具的公共输出不含实例诊断，成功切换和全部失败都保留本地记录", async (t) => {
	let allDown = false;
	const privateBody = "PRIVATE_UPSTREAM_TOKEN /private/token.json https://private-gateway.invalid/";
	const server = await startMockServer((request, response) => {
		if (allDown || request.path.startsWith("/down/")) {
			return sendJson(response, 503, { detail: privateBody }, { "retry-after": "15", "x-request-id": "PRIVATE_REQUEST_ID" });
		}
		sendJson(response, 200, {
			success: true, links: [{ url: "https://example.com/page" }],
			data: { web: [{ title: "Page", url: "https://example.com/page" }], html: "<p>Page</p>" },
		});
	});
	t.after(() => server.close());
	const url = "https://example.com/";
	for (const [create, input] of [
		[createSearchTool, { query: "page", domains: ["example.com"], quality: "deep" }],
		[createFetchTool, { url, format: "html" }],
		[createMapTool, { url, instructions: "docs" }],
	] as const) {
		for (const fail of [false, true]) {
			allDown = fail;
			const { dir, runtime } = harness([
				anysearchInstance("PRIVATE_SKIP", server.base), firecrawlInstance("PRIVATE_DOWN", `${server.base}/down`),
				firecrawlInstance("PRIVATE_HIT", `${server.base}/up`),
			], { defaultChain: ["PRIVATE_SKIP", "PRIVATE_DOWN", "PRIVATE_HIT"], fetchChain: ["PRIVATE_SKIP", "PRIVATE_DOWN", "PRIVATE_HIT"] });
			t.after(() => rmSync(dir, { recursive: true, force: true }));
			const tool = create(runtime);
			const call = fauxToolCall(tool.name, input);
			const outcome = await runToolCall(call, {
				tools: [{ ...tool, execute: (id, args, signal) => tool.execute(id, args, signal, undefined, TOOL_CONTEXT) }],
				context: { messages: [] }, assistantMessage: fauxAssistantMessage(call),
			});
			assert.equal(outcome.isError, fail, tool.name);
			const { content, structuredContent, details } = outcome.result;
			const output = structuredContent as JsonObject;
			const payload = JSON.stringify([content, structuredContent]);
			assert.doesNotMatch(payload, /PRIVATE_|private-gateway|token\.json|"instance"/);
			assert.ok(!payload.includes(dir) && !payload.includes(server.base));
			assert.match(JSON.stringify(details), /PRIVATE_SKIP/);
			assert.match(JSON.stringify(details), /PRIVATE_UPSTREAM_TOKEN/);
			assert.match(statusText(runtime), /PRIVATE_DOWN.*上次错误 server 503/);
			if (fail) {
				assert.deepEqual(output.attempts, Array(2).fill({ provider: "firecrawl", code: "server", status: 503 }));
				assert.match(String(output.error), /上游请求失败.*15 秒/);
			} else {
				assert.equal(output.providerUsed, "firecrawl");
				assert.equal(output.degraded, true);
				assert.equal(details.instance, "PRIVATE_HIT");
				assert.match(statusText(runtime), /上次命中：PRIVATE_HIT/);
				const { config, service } = runtime.snapshot();
				const rows = instanceRows(runtime, config, service);
				assert.match(rows.find((row) => row.id === "PRIVATE_DOWN")!.label, /上次错误 server 503/);
				assert.match(rows.find((row) => row.id === "PRIVATE_HIT")!.label, /上次命中/);
				const rendered = render(tool.renderResult!(outcome.result, renderOptions(true), theme, {} as never));
				assert.match(rendered, /PRIVATE_DOWN/);
				assert.match(rendered, /PRIVATE_SKIP/);
			}
		}
	}
});

test("配置读取失败、缺少凭据和参数错误不向公共结果回显路径或变量名", async (t) => {
	const { dir, runtime, configPath } = harness([{ id: "PRIVATE_OFF", preset: "tavily", keys: ["${PRIVATE_MISSING_KEY}"] }]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createFetchTool(runtime);
	const url = "https://example.com/";
	const unavailable = await tool.execute("id", { url }, undefined, undefined, TOOL_CONTEXT);
	assert.match(textOf(unavailable.content), /没有可用供应商/);
	assert.match(unavailable.details.error ?? "", /PRIVATE_MISSING_KEY/);
	const invalid = await tool.execute("id", { url: "/private/token.json" }, undefined, undefined, TOOL_CONTEXT);
	assert.match(textOf(invalid.content), /参数错误.*url/);
	writeFileSync(configPath, "{ broken", "utf8");
	const broken = await tool.execute("id", { url }, undefined, undefined, TOOL_CONTEXT);
	assert.match(textOf(broken.content), /配置失败/);
	assert.ok(broken.details.error?.includes(configPath));
	for (const result of [unavailable, invalid, broken]) {
		const payload = JSON.stringify([result.content, result.structuredContent]);
		assert.doesNotMatch(payload, /PRIVATE_|token\.json|search\.json/);
		assert.ok(!payload.includes(dir));
		assert.deepEqual((result.structuredContent as JsonObject).attempts, []);
	}
});

test("本地配额拦截计入实例切换，但不是已经发出的失败请求", async (t) => {
	let fail = false;
	const server = await startMockServer((request, response) => {
		if (request.path === "/search") return sendJson(response, 200, { results: [] });
		if (fail) return sendJson(response, 502, { detail: "PRIVATE_REASON" });
		sendJson(response, 200, searchBody([]));
	});
	t.after(() => server.close());
	const { dir, runtime } = harness([
		{ ...tavilyInstance("PRIVATE_QUOTA", server.base), keyQuota: { limit: 1, period: "day" } },
		anysearchInstance("PRIVATE_BACKUP", server.base),
	], { defaultChain: ["PRIVATE_QUOTA", "PRIVATE_BACKUP"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tool = createSearchTool(runtime);
	const run = () => tool.execute("id", { query: "q" }, undefined, undefined, TOOL_CONTEXT);
	assert.equal((await run()).details.instance, "PRIVATE_QUOTA");
	const switched = await run();
	assert.equal(switched.details.degraded, true);
	assert.match(switched.details.diagnostics?.join("；") ?? "", /请求前跳过：PRIVATE_QUOTA.*quota/);
	fail = true;
	const failed = await run();
	const output = failed.structuredContent as JsonObject;
	assert.deepEqual(output.attempts, [{ provider: "anysearch", code: "server", status: 502 }]);
	assert.deepEqual(output.unattempted, [{ provider: "tavily" }]);
	assert.deepEqual(server.requests.map((request) => request.path), ["/search", "/v1/search", "/v1/search"]);
	assert.doesNotMatch(JSON.stringify([failed.content, output]), /PRIVATE_/);
});

test("切换后取消只向模型提示取消，结构化结果保留之前发出的失败请求", async (t) => {
	const controller = new AbortController();
	const server = await startMockServer((request, response) => {
		if (request.path.startsWith("/slow/")) return controller.abort();
		sendJson(response, 503, { detail: "PRIVATE_FAILURE" });
	});
	t.after(() => server.close());
	const { dir, runtime } = harness([
		anysearchInstance("PRIVATE_DOWN", server.base), anysearchInstance("PRIVATE_SLOW", `${server.base}/slow`),
		tavilyInstance("PRIVATE_UNUSED", server.base),
	], { defaultChain: ["PRIVATE_DOWN", "PRIVATE_SLOW", "PRIVATE_UNUSED"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const result = await createSearchTool(runtime).execute("id", { query: "q" }, controller.signal, undefined, TOOL_CONTEXT);
	const output = result.structuredContent as JsonObject;
	assert.equal(textOf(result.content), "请求已取消");
	assert.equal(output.error, "请求已取消");
	assert.deepEqual(output.attempts, [{ provider: "anysearch", code: "server", status: 503 }]);
	assert.deepEqual(output.unattempted, [{ provider: "tavily" }]);
	assert.doesNotMatch(JSON.stringify(output), /PRIVATE_/);
	assert.match(result.details.error ?? "", /PRIVATE_DOWN/);
	assert.equal(server.requests.length, 2);
});

test("配置未变时复用服务，改动后重建", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, searchBody([{ title: "ok", url: "https://example.com/ok" }])),
	);
	t.after(() => server.close());
	const { dir, configPath, runtime } = harness([anysearchInstance("main", server.base)]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const first = runtime.snapshot().service;
	assert.equal(runtime.snapshot().service, first);

	writeFileSync(
		configPath,
		`${JSON.stringify({ instances: [anysearchInstance("main", server.base)], defaultChain: ["main"] }, null, 2)}\n`,
		"utf8",
	);
	const bumped = new Date(Date.now() + 5_000);
	utimesSync(configPath, bumped, bumped);

	const second = runtime.snapshot();
	assert.notEqual(second.service, first);
	assert.deepEqual(second.config.searchChain, ["main"]);
});

test("/search 列出实例状态与配置提示", async (t) => {
	const empty = harness([]);
	t.after(() => rmSync(empty.dir, { recursive: true, force: true }));
	assert.match(statusText(empty.runtime), /还没有实例/);
	assert.match(statusText(empty.runtime), /anysearch/);

	const configured = harness(
		[
			anysearchInstance("main", "http://127.0.0.1:9"),
			{ id: "tavily-pool", preset: "tavily", mode: "pool", baseUrl: "https://tavily.example.com", keys: ["${UNSET_KEY}"] },
			{ id: "off", preset: "anysearch", mode: "sdk", keys: [], enabled: false },
		],
		{ defaultChain: ["main"], fetchChain: ["main"] },
	);
	t.after(() => rmSync(configured.dir, { recursive: true, force: true }));

	const text = statusText(configured.runtime);
	assert.match(text, /main\s+anysearch · sdk · 已配置/);
	assert.match(text, /tavily-pool\s+tavily · pool · 未配置（凭证变量未设置：UNSET_KEY）/);
	assert.match(text, /off\s+anysearch · sdk · 已禁用/);
	assert.match(text, /搜索链：main/);
	assert.match(text, /抓取链：main/);
	assert.match(text, /\/search test/);

	writeFileSync(configured.configPath, "{ not json", "utf8");
	const bumped = new Date(Date.now() + 10_000);
	utimesSync(configured.configPath, bumped, bumped);
	assert.match(statusText(configured.runtime), /读取失败/);
});

test("/search 命令列状态、测试连接与用法提示", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, searchBody([{ title: "ok", url: "https://example.com/ok" }])),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([
		anysearchInstance("main", server.base), anysearchInstance("off-chain", `${server.base}/off-chain`),
	], { defaultChain: ["main"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const notices: { message: string; type?: string }[] = [];
	const ctx = {
		ui: {
			notify: (message: string, type?: string) => notices.push({ message, type }),
		},
	} as unknown as ExtensionCommandContext;
	const command = createSearchCommand(runtime);

	await command.handler("", ctx);
	assert.equal(notices.at(-1)?.type, "info");
	assert.match(notices.at(-1)?.message ?? "", /实例：/);

	await command.handler("test", ctx);
	assert.equal(notices.at(-1)?.type, "info");
	assert.match(notices.at(-1)?.message ?? "", /连接正常：main（anysearch）/);
	assert.equal(server.requests.length, 1);

	await command.handler("test off-chain", ctx);
	assert.match(notices.at(-1)?.message ?? "", /连接正常：off-chain（anysearch）/);
	assert.equal(server.requests.at(-1)?.path, "/off-chain/v1/search");

	await command.handler("test missing", ctx);
	assert.equal(notices.at(-1)?.type, "error");
	assert.match(notices.at(-1)?.message ?? "", /未知实例/);

	await command.handler("bogus", ctx);
	assert.equal(notices.at(-1)?.type, "warning");
	assert.match(notices.at(-1)?.message ?? "", /用法：\/search/);
});

test("quality 进入请求，降级说明出现在文本与 structuredContent.notes", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, searchBody([{ title: "Pi 文档", url: "https://example.com/pi" }])),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("main", server.base)]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const tool = createSearchTool(runtime);
	const result = await tool.execute(
		"call-1",
		{ query: "pi 扩展", quality: "deep" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);

	assert.equal(result.isError, undefined);
	assert.match(textOf(result.content), /备注：anysearch 没有质量参数，quality=deep/);
	const structured = result.structuredContent as { notes: string[] };
	assert.match(structured.notes.join("；"), /anysearch 没有质量参数，quality=deep/);
});
