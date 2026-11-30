import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

const SEARCH_RESPONSE = {
	results: [
		{
			rerank_score: 2.4,
			title: "DeepSeek V4",
			url: "https://example.com/deepseek-v4",
			snippet: "Short snippet.",
			summary: "Long summary meant for a model.",
			content: "Page content in markdown.",
			date: "2026-06-01T00:00:00+00:00",
			site_name: "Example News",
		},
	],
};

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function deepseek(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "deepseek", preset: "deepseek", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"], ...overrides };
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

test("搜索请求构造与结果映射", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([deepseek(server.base)])).search({
		query: "DeepSeek V4 release",
		limit: 5,
		contents: "markdown",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/v1/tools/search");
	assert.equal(request.headers.authorization, "Bearer key-a");
	assert.deepEqual(request.json, { query: "DeepSeek V4 release", count: 5, need_content: true });

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "DeepSeek V4");
	assert.equal(result.url, "https://example.com/deepseek-v4");
	assert.equal(result.snippet, "Short snippet.");
	assert.equal(result.content, "Page content in markdown.");
	assert.equal(result.date, "2026-06-01T00:00:00+00:00");
	assert.equal(result.score, 2.4);
	assert.equal(result.instance, "deepseek");
});

test("contents 非 markdown 时不请求正文，content 取 summary", async (t) => {
	for (const contents of ["none", "summary"] as const) {
		const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([deepseek(server.base)])).search({ query: "node 26", limit: 3, contents });
		const request = server.requests[0];
		assert.ok(request);
		assert.equal((request.json as Record<string, unknown>).need_content, false, contents);

		const result = response.results[0];
		assert.ok(result);
		assert.equal(result.content, contents === "none" ? undefined : "Long summary meant for a model.", contents);
	}
});

test("OpenAI 风格错误保留状态码与消息", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(
			response,
			401,
			{
				error: {
					message: "Authentication Fails",
					type: "authentication_error",
					param: null,
					code: "invalid_api_key",
				},
			},
			{ "x-request-id": "ds-req-401" },
		),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([deepseek(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 401);
	assert.equal(error.requestId, "ds-req-401");
	assert.match(error.message, /HTTP 401: Authentication Fails/);
	assert.doesNotMatch(error.message, /key-a/);
});

test("不支持的参数在显式实例上直接报错，不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const search = service(config([deepseek(server.base)]));
	for (const params of [{ domains: ["example.com"] }, { freshness: "day" as const }, { answer: true }]) {
		const error = await rejection(search.search({ query: "node 26", instance: "deepseek", ...params }));
		assert.equal(error.code, "invalidRequest");
		assert.match(error.message, /不支持/);
	}
	assert.equal(server.requests.length, 0);
});

test("fetch 请求只发 url，正文取 content", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { title: "Example article", content: "# Example article\n\nArticle content." }),
	);
	t.after(() => server.close());

	const response = await service(config([deepseek(server.base)])).extract({ url: "https://example.com/a" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v1/tools/fetch");
	assert.deepEqual(request.json, { url: "https://example.com/a" });
	assert.equal(response.title, "Example article");
	assert.equal(response.content, "# Example article\n\nArticle content.");
	assert.equal(response.instance, "deepseek");
});

test("fetch 的 404 按请求错误带出上游结论", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 404, {
			error: { message: "Page could not be retrieved", type: "invalid_request_error", param: null, code: "not_found" },
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([deepseek(server.base)])).extract({ url: "https://example.com/a" }));
	assert.equal(error.code, "invalidRequest");
	assert.equal(error.status, 404);
	assert.match(error.message, /Page could not be retrieved/);
});

test("quality 没有对应字段，advanced 与 deep 照常请求并在 notes 说明", async (t) => {
	const cases = [
		{ quality: "basic" as const, note: undefined },
		{ quality: "advanced" as const, note: /deepseek 没有质量参数，quality=advanced 已按默认深度请求/ },
		{ quality: "deep" as const, note: /deepseek 没有质量参数，quality=deep 已按默认深度请求/ },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([deepseek(server.base)])).search({
			query: "node 26",
			limit: 1,
			quality: item.quality,
		});
		assert.equal(server.requests.length, 1, item.quality);
		assert.equal((server.requests[0]?.json as Record<string, unknown>).query, "node 26", item.quality);
		if (item.note) assert.match(response.notes.join("；"), item.note, item.quality);
		else assert.deepEqual(response.notes, [], item.quality);
		assert.equal(response.results.length, 1, item.quality);
	}
});
