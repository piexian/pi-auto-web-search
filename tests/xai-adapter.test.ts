import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

const RESPONSE_BODY = {
	id: "resp-1",
	output: [
		{ type: "web_search_call", id: "call-1", status: "completed" },
		{
			type: "message",
			role: "assistant",
			content: [
				{
					type: "output_text",
					text: "xAI is an AI company.[[1]](https://x.ai/company)",
					annotations: [
						{ type: "url_citation", url: "https://x.ai/company", start_index: 18, end_index: 47, title: "1" },
						{ type: "url_citation", url: "https://x.ai/", start_index: 0, end_index: 0, title: "2" },
					],
				},
			],
		},
	],
	citations: ["https://x.ai/", "https://example.com/report"],
};

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function xai(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "xai", preset: "xai", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"], ...overrides };
}

function service(loaded: LoadedConfig): SearchService {
	return new SearchService(loaded, new HttpClient(loaded, { env: ENV }));
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof ProviderError, `预期 ProviderError，实际 ${String(error)}`);
		return error;
	}
	assert.fail("预期请求失败，但成功返回了");
}

/** 适配器固定追加的实时提示词，freshness 再追加发布窗口。 */
function realTimePrompt(query: string, window?: string): string {
	const windowText = window === undefined ? "" : `只采纳最近${window}内发布的内容。`;
	return `${query}\n\n优先采用当前可访问的来源，并核对页面发布或更新日期。${windowText}`;
}

test("搜索请求构造与答案、来源映射", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	const response = await service(config([xai(server.base)])).search({ query: "What is xAI?", limit: 5 });

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/v1/responses");
	assert.equal(request.headers.authorization, "Bearer key-a");
	assert.deepEqual(request.json, {
		model: "grok-4.7",
		input: [{ role: "user", content: realTimePrompt("What is xAI?") }],
		tools: [{ type: "web_search" }],
		reasoning: { effort: "low" },
	});

	assert.equal(response.answer, "xAI is an AI company.[[1]](https://x.ai/company)");
	assert.deepEqual(
		response.results.map((result) => result.url),
		["https://x.ai/company", "https://x.ai/", "https://example.com/report"],
	);
	assert.equal(response.results[0]?.title, "https://x.ai/company");
	assert.equal(response.instance, "xai");
	assert.deepEqual(response.notes, []);
});

test("域名过滤放进 web_search 工具，模型可用实例配置覆盖", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	await service(config([xai(server.base, { model: "grok-4-fast" })])).search({
		query: "node 26",
		instance: "xai",
		domains: ["example.com", "example.org"],
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.deepEqual(request.json, {
		model: "grok-4-fast",
		input: [{ role: "user", content: realTimePrompt("node 26") }],
		tools: [{ type: "web_search", filters: { allowed_domains: ["example.com", "example.org"] } }],
		reasoning: { effort: "low" },
	});
});

test("点名 xAI 时跳过启用 x_search 的实例，另一个实例完整发送 5 个域名", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());
	const search = service(config([
		xai(`${server.base}/with-x`, { id: "with-x", xSearch: true }),
		xai(`${server.base}/web-only`, { id: "web-only" }),
	], { defaultChain: ["with-x", "web-only"] }));
	const domains = Array.from({ length: 5 }, (_, index) => `site${index}.example`);
	for (const [field, filter] of [["domains", "allowed_domains"], ["excludeDomains", "excluded_domains"]] as const) {
		const result = await search.search({ query: "q", provider: "xai", [field]: domains });
		assert.equal(result.instance, "web-only");
		assert.equal(result.degraded, false);
		const body = server.requests.at(-1)?.json as Record<string, unknown>;
		assert.deepEqual(body.tools, [{ type: "web_search", filters: { [filter]: domains } }]);
	}
	assert.deepEqual(server.requests.map(({ path }) => path), ["/web-only/v1/responses", "/web-only/v1/responses"]);

	const unfiltered = await search.search({ query: "q", provider: "xai" });
	assert.equal(unfiltered.instance, "with-x");
	const body = server.requests.at(-1)?.json as Record<string, unknown>;
	assert.deepEqual(body.tools, [{ type: "web_search" }, { type: "x_search" }]);
});

test("401 保留状态码与上游消息", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 401, { error: { message: "Invalid API key", type: "authentication_error" } }, {
			"x-request-id": "xai-req-401",
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([xai(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 401);
	assert.equal(error.requestId, "xai-req-401");
	assert.match(error.message, /Invalid API key/);
});

test("400 模型错误按请求错误返回", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 400, {
			error: { message: "Model not found: grok-4.7", type: "invalid_request_error", code: "model_not_found" },
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([xai(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "invalidRequest");
	assert.equal(error.status, 400);
	assert.match(error.message, /Model not found/);
});

test("显式实例拒绝 contents，不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	const search = service(config([xai(server.base)]));
	for (const params of [{ contents: "markdown" as const }, { contents: "summary" as const }]) {
		const error = await rejection(search.search({ query: "node 26", instance: "xai", ...params }));
		assert.equal(error.code, "invalidRequest");
		assert.match(error.message, /不支持/);
	}
	assert.equal(server.requests.length, 0);
});

test("freshness 走提示词软约束：不跳过实例、不产生 notes", async (t) => {
	const cases = [
		{ freshness: "day" as const, window: "一天" },
		{ freshness: "week" as const, window: "一周" },
		{ freshness: "month" as const, window: "一个月" },
		{ freshness: "year" as const, window: "一年" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
		t.after(() => server.close());

		const response = await service(config([xai(server.base)])).search({
			query: "node 26",
			instance: "xai",
			freshness: item.freshness,
		});
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.deepEqual(body.input, [{ role: "user", content: realTimePrompt("node 26", item.window) }], item.freshness);
		assert.deepEqual(response.notes, [], item.freshness);
		assert.equal(response.results.length, 3, item.freshness);
	}
});

test("抓取链上跳过 xai，显式指定时报不支持抓取", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	// 无抓取能力的实例即使配置 priority 也不进入默认抓取链。
	const byPriority = config([xai(server.base, { priority: 5 })]);
	assert.deepEqual(byPriority.fetchChain, []);

	const loaded = config([xai(server.base)], { fetchChain: ["xai"] });
	assert.deepEqual(loaded.fetchChain, ["xai"]);

	const error = await rejection(service(loaded).extract({ url: "https://example.com/a", instance: "xai" }));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /不支持 抓取/);

	const skipped = await rejection(service(loaded).extract({ url: "https://example.com/a" }));
	assert.match(skipped.message, /已跳过 xai/);
	assert.match(skipped.message, /抓取/);
	assert.equal(server.requests.length, 0);
});

test("quality 三档只决定 reasoning", async (t) => {
	const cases = [
		{ quality: "basic" as const, effort: "low" },
		{ quality: "advanced" as const, effort: "medium" },
		{ quality: "deep" as const, effort: "high" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
		t.after(() => server.close());

		await service(config([xai(server.base)])).search({ query: "node 26", limit: 1, quality: item.quality });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.deepEqual(body.tools, [{ type: "web_search" }], item.quality);
		assert.deepEqual(body.reasoning, { effort: item.effort }, item.quality);
	}
});

test("xSearch 是实例固定开关，quality 不改变工具列表", async (t) => {
	const cases = [
		{ xSearch: true, quality: "basic" as const, tools: [{ type: "web_search" }, { type: "x_search" }] },
		{ xSearch: true, quality: "deep" as const, tools: [{ type: "web_search" }, { type: "x_search" }] },
		{ xSearch: false, quality: "deep" as const, tools: [{ type: "web_search" }] },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
		t.after(() => server.close());

		await service(config([xai(server.base, { xSearch: item.xSearch })])).search({
			query: "node 26",
			limit: 1,
			quality: item.quality,
		});
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.deepEqual(body.tools, item.tools, `${item.xSearch}/${item.quality}`);
	}
});

test("reasoning、web_search_call 与 custom_tool_call 不进入答案，引用按 URL 去重", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, {
		output: [
			{ type: "reasoning", summary: [{ type: "summary_text", text: "内部推理" }] },
			{ type: "web_search_call", id: "call-1", status: "completed", action: { type: "search", query: "内部查询" } },
			{ type: "custom_tool_call", id: "call-2", name: "x_search", input: "内部工具入参" },
			{
				type: "message",
				role: "assistant",
				content: [
					{ type: "output_text", text: "最终答案。", annotations: [{ type: "url_citation", url: "https://x.ai/post" }] },
				],
			},
		],
		citations: ["https://x.ai/post", "https://example.com/report", "https://x.ai/post"],
	}));
	t.after(() => server.close());

	const response = await service(config([xai(server.base)])).search({ query: "node 26", quality: "deep" });
	assert.equal(response.answer, "最终答案。");
	assert.doesNotMatch(response.answer ?? "", /内部推理|内部工具入参|内部查询/);
	assert.deepEqual(response.results.map((item) => item.url), ["https://x.ai/post", "https://example.com/report"]);
});

test("sourceMode 只作为提示词软约束，不进请求字段也不写 notes", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	const response = await service(config([xai(server.base)])).search({ query: "node 26", sourceMode: "authoritative" });

	const request = server.requests[0];
	assert.ok(request);
	const body = request.json as { input: { content: string }[] };
	assert.match(body.input[0]?.content ?? "", /优先采用权威垂直信源/);
	assert.equal("sourceMode" in (request.json as Record<string, unknown>), false);
	assert.deepEqual(response.notes, []);
});

test("topic=news 只写进提示词，不进请求字段也不写 notes", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	const response = await service(config([xai(server.base)])).search({ query: "node 26", topic: "news" });

	const request = server.requests[0];
	assert.ok(request);
	const body = request.json as { input: { content: string }[]; tools: unknown[] };
	assert.match(body.input[0]?.content ?? "", /优先采用近期新闻报道/);
	assert.equal("topic" in (request.json as Record<string, unknown>), false);
	assert.deepEqual(body.tools, [{ type: "web_search" }]);
	assert.deepEqual(response.notes, []);
});

test("topic=general 不追加提示词约束", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, RESPONSE_BODY));
	t.after(() => server.close());

	await service(config([xai(server.base)])).search({ query: "node 26", topic: "general" });

	const body = server.requests[0]?.json as { input: { content: string }[] };
	assert.doesNotMatch(body.input[0]?.content ?? "", /新闻报道/);
});
