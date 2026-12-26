import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { BAIDU_API_KEY: "baidu-secret-key" };

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function baidu(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "baidu", preset: "baidu", mode: "sdk", baseUrl: base, keys: ["${BAIDU_API_KEY}"], ...overrides };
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

test("搜索请求使用官方字段，映射 references 并保留 request_id", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			code: 0,
			references: [
				{
					title: "百度文档",
					url: "https://example.com/baidu",
					content: "Baidu search content.",
					date: "2026-01-02",
					type: "web",
				},
			],
			request_id: "req-baidu-search-1",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([baidu(server.base)])).search({
		query: "百度搜索",
		limit: 7,
		domains: ["example.com", "docs.example.com"],
		excludeDomains: ["spam.example"],
		freshness: "week",
		contents: "summary",
		quality: "deep",
		sourceMode: "authoritative",
		topic: "news",
		country: "cn",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/v2/ai_search/web_search");
	assert.equal(request.headers.authorization, "Bearer baidu-secret-key");
	assert.equal(request.headers["content-type"], "application/json");
	assert.deepEqual(request.json, {
		messages: [{ role: "user", content: "百度搜索" }],
		search_source: "baidu_search_v2",
		resource_type_filter: [{ type: "web", top_k: 7 }],
		search_filter: {
			match: { site: ["example.com", "docs.example.com"] },
			range: { page_time: { gte: "now-1w/d", lte: "now/d" } },
		},
		block_websites: ["spam.example"],
	});

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "百度文档");
	assert.equal(result.url, "https://example.com/baidu");
	assert.equal(result.snippet, "Baidu search content.");
	assert.equal(result.content, "Baidu search content.");
	assert.equal(result.date, "2026-01-02");
	assert.equal(response.requestId, "req-baidu-search-1");
	assert.deepEqual(response.notes, [
		"baidu 没有质量参数，quality=deep 已按默认深度请求",
		"baidu 没有信源范围参数，sourceMode=authoritative 已按供应商默认信源请求",
		"baidu 没有主题参数，topic=news 已按通用主题请求",
		"baidu 没有地区参数，country=CN 已按供应商默认地区请求",
	]);
});

test("freshness 的四个公共值映射到完整 page_time range", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { references: [] }));
	t.after(() => server.close());

	const cases = [
		{ freshness: "day" as const, pageTime: { gte: "now-1d/d", lte: "now/d" } },
		{ freshness: "week" as const, pageTime: { gte: "now-1w/d", lte: "now/d" } },
		{ freshness: "month" as const, pageTime: { gte: "now-1M/d", lte: "now/d" } },
		{ freshness: "year" as const, pageTime: { gte: "now-1y/d", lte: "now/d" } },
	];

	for (const item of cases) {
		await service(config([baidu(server.base)])).search({
			query: item.freshness,
			limit: 3,
			freshness: item.freshness,
		});
		const request = server.requests.at(-1);
		assert.ok(request, item.freshness);
		assert.deepEqual(
			request.json,
			{
				messages: [{ role: "user", content: item.freshness }],
				search_source: "baidu_search_v2",
				resource_type_filter: [{ type: "web", top_k: 3 }],
				search_filter: { range: { page_time: item.pageTime } },
			},
			item.freshness,
		);
	}
});

test("query 按百度字符规则校验 72 字符边界", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { references: [] }));
	t.after(() => server.close());

	const search = service(config([baidu(server.base)]));
	const validQueries = [
		"a".repeat(72),
		"中".repeat(36),
		`${"中".repeat(35)}ab`,
	];
	for (const query of validQueries) {
		const response = await search.search({ query, instance: "baidu" });
		assert.equal(response.results.length, 0, query);
	}
	assert.equal(server.requests.length, validQueries.length);
	for (const [index, query] of validQueries.entries()) {
		const request = server.requests[index];
		assert.ok(request, query);
		assert.deepEqual(
			(request.json as { messages: Array<{ content: string }> }).messages,
			[{ role: "user", content: query }],
			query,
		);
	}

	const invalidQueries = ["a".repeat(73), "中".repeat(37), `${"中".repeat(35)}abc`];
	for (const query of invalidQueries) {
		const error = await rejection(search.search({ query, instance: "baidu" }));
		assert.equal(error.code, "invalidRequest", query);
		assert.match(error.message, /72/);
		assert.doesNotMatch(error.message, /baidu-secret-key/);
	}
	assert.equal(server.requests.length, validQueries.length);
});

test("HTTP 200 业务错误保留 request_id、分类且不暴露 API Key", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			code: "INVALID_ARGUMENT",
			message: "invalid api key",
			error: "request rejected: baidu-secret-key",
			request_id: "req-baidu-business-error",
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([baidu(server.base)])).search({ query: "业务失败" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 200);
	assert.equal(error.requestId, "req-baidu-business-error");
	assert.match(error.message, /INVALID_ARGUMENT/);
	assert.match(error.message, /invalid api key/);
	assert.doesNotMatch(error.message, /baidu-secret-key/);
});

test("抓取按 format 发送 text 或 markdown 并映射结果", async (t) => {
	for (const format of ["markdown", "text"] as const) {
		const server = await startMockServer((_request, response) =>
			sendJson(response, 200, {
				results: [
					{
						url: "https://example.com/page",
						title: "Example page",
						content: format === "text" ? "Plain body." : "# Markdown body",
						published_date: "2026-01-03",
					},
				],
				failed_results: [],
				request_id: `req-baidu-fetch-${format}`,
			}),
		);
		t.after(() => server.close());

		const response = await service(config([baidu(server.base)])).extract({
			url: "https://example.com/page",
			format,
		});
		const request = server.requests[0];
		assert.ok(request, format);
		assert.equal(request.method, "POST", format);
		assert.equal(request.path, "/v2/ai_search/web_fetch", format);
		assert.equal(request.headers.authorization, "Bearer baidu-secret-key", format);
		assert.deepEqual(request.json, {
			urls: ["https://example.com/page"],
			content: { format },
		}, format);
		assert.equal(response.format, format);
		assert.equal(response.title, "Example page");
		assert.equal(response.content, format === "text" ? "Plain body." : "# Markdown body");
		assert.equal(response.requestId, `req-baidu-fetch-${format}`);
	}
});

test("抓取 HTTP 200 业务错误、failed_results 和空正文都失败", async (t) => {
	const cases = [
		{
			label: "business",
			body: { code: "UPSTREAM_ERROR", error: "upstream failed", request_id: "req-baidu-fetch-business" },
			code: "server" as const,
			requestId: "req-baidu-fetch-business",
		},
		{
			label: "failed_results",
			body: {
				results: [{ content: "ignored" }],
				failed_results: [{ url: "https://example.com/page", error: "fetch failed" }],
				request_id: "req-baidu-fetch-failed",
			},
			code: "network" as const,
			requestId: "req-baidu-fetch-failed",
		},
		{
			label: "empty content",
			body: {
				results: [{ title: "Empty", content: "   " }],
				failed_results: [],
				request_id: "req-baidu-fetch-empty",
			},
			code: "network" as const,
			requestId: "req-baidu-fetch-empty",
		},
	] as const;

	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, item.body));
		t.after(() => server.close());
		const error = await rejection(service(config([baidu(server.base)])).extract({ url: "https://example.com/page" }));
		assert.equal(error.code, item.code, item.label);
		assert.equal(error.status, 200, item.label);
		assert.equal(error.requestId, item.requestId, item.label);
	}
});

test("不支持的搜索参数和抓取格式在发请求前拒绝", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { references: [] }));
	t.after(() => server.close());
	const search = service(config([baidu(server.base)]));

	for (const params of [{ answer: true }, { contents: "markdown" as const }]) {
		const error = await rejection(search.search({ query: "q", instance: "baidu", ...params }));
		assert.equal(error.code, "invalidRequest");
		assert.match(error.message, /不支持/);
	}

	for (const request of [
		{ format: "html" as const },
		{ format: "json" as const, schema: { type: "object" } },
		{ format: "links" as const },
	]) {
		const error = await rejection(search.extract({ url: "https://example.com/page", instance: "baidu", ...request }));
		assert.equal(error.code, "invalidRequest", request.format);
		assert.match(error.message, /不支持/, request.format);
	}
	assert.equal(server.requests.length, 0);
});
