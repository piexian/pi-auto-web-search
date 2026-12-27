import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

const SEARCH_ENVELOPE = {
	code: 0,
	message: "success",
	request_id: "any-req-1",
	data: {
		results: [
			{
				title: "Example source",
				url: "https://example.com/article",
				snippet: "A short source summary.",
				content: "Cleaned page content.",
			},
		],
		metadata: { total_results: 1, search_time_ms: 312 },
	},
};

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function anysearch(base: string): Record<string, unknown> {
	return { id: "anysearch", preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] };
}

function tavily(base: string): Record<string, unknown> {
	return { id: "tavily", preset: "tavily", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] };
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

test("匿名搜索按 code 判成败并读取限流头", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, SEARCH_ENVELOPE, {
			"x-ratelimit-limit": "10",
			"x-ratelimit-remaining": "8",
			"x-ratelimit-reset": "1767225600",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([anysearch(server.base)])).search({
		query: "node 26",
		limit: 5,
		contents: "summary",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v1/search");
	assert.equal(request.headers.authorization, undefined);
	assert.deepEqual(request.json, { query: "node 26", max_results: 5 });
	assert.equal(server.requests.length, 1, "contents: summary 不应二次抓取正文");

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "Example source");
	assert.equal(result.url, "https://example.com/article");
	assert.equal(result.snippet, "A short source summary.");
	assert.equal(result.content, "Cleaned page content.");
	assert.equal(result.instance, "anysearch");
	assert.equal(result.providerUsed, "anysearch");
	assert.equal(response.requestId, "any-req-1");
	assert.deepEqual(response.rateLimit, { limit: 10, remaining: 8, reset: 1767225600 });
	assert.deepEqual(response.notes, []);
});

test("limit 20 裁剪到 10 并写明原因", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_ENVELOPE));
	t.after(() => server.close());

	const response = await service(config([anysearch(server.base)])).search({ query: "node 26", limit: 20 });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal((request.json as Record<string, unknown>).max_results, 10);
	assert.equal(response.notes.length, 1);
	assert.match(response.notes[0] ?? "", /10/);
});

test("HTTP 200 但 code 非零按业务失败处理", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { code: -1, message: "Query is required.", request_id: "any-req-2" }),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([anysearch(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "server");
	assert.equal(error.status, 200);
	assert.equal(error.requestId, "any-req-2");
	assert.match(error.message, /code=-1/);
	assert.match(error.message, /Query is required/);
});

test("extract 只发送 url 字段", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			code: 0,
			message: "success",
			request_id: "any-req-3",
			data: { url: "https://example.com/a", title: "Example", content: "Extracted page content." },
		}),
	);
	t.after(() => server.close());

	const response = await service(config([anysearch(server.base)])).extract({ url: "https://example.com/a" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v1/extract");
	assert.deepEqual(Object.keys(request.json as Record<string, unknown>), ["url"]);
	assert.equal(response.title, "Example");
	assert.equal(response.content, "Extracted page content.");
	assert.equal(response.requestId, "any-req-3");
});

test("402 只保留状态码与 request_id，不泄露 body", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 402, {
			code: -1,
			message: "Your account is ready.\nusername=u\npassword=p\napi_key=as_sk_secret",
			request_id: "any-req-402",
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([anysearch(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "quota");
	assert.equal(error.status, 402);
	assert.equal(error.requestId, "any-req-402");
	assert.equal(error.message, "HTTP 402: 额度不足");
	assert.doesNotMatch(error.message, /as_sk_secret|password|username/);
});

test("显式 anysearch 实例拒绝不支持的参数，不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_ENVELOPE));
	t.after(() => server.close());

	const search = service(config([anysearch(server.base)]));
	for (const params of [{ domains: ["example.com"] }, { freshness: "day" as const }, { answer: true }]) {
		const error = await rejection(search.search({ query: "node 26", instance: "anysearch", ...params }));
		assert.equal(error.code, "invalidRequest");
		assert.match(error.message, /不支持/);
	}
	assert.equal(server.requests.length, 0);
});

test("默认链跳过不支持参数的实例并记录原因", async (t) => {
	const anyServer = await startMockServer((request, response) => sendJson(response, 200, SEARCH_ENVELOPE));
	const tavilyServer = await startMockServer((request, response) =>
		sendJson(response, 200, {
			results: [{ title: "Tavily", url: "https://example.com/t", content: "Tavily summary." }],
			request_id: "tavily-req-1",
		}),
	);
	t.after(() => anyServer.close());
	t.after(() => tavilyServer.close());

	const loaded = config([anysearch(anyServer.base), tavily(tavilyServer.base)], {
		defaultChain: ["anysearch", "tavily"],
	});
	const response = await service(loaded).search({ query: "node 26", domains: ["example.com"] });

	assert.equal(anyServer.requests.length, 0);
	assert.equal(tavilyServer.requests.length, 1);
	assert.equal(response.instance, "tavily");
	assert.equal(response.notes.length, 1);
	assert.match(response.notes[0] ?? "", /anysearch 不支持 domains/);
	assert.match(response.skipped.join("；"), /anysearch.*domains/);
	assert.equal(response.degraded, false);
});

test("quality 没有对应字段，advanced 与 deep 照常请求并在 notes 说明", async (t) => {
	const cases = [
		{ quality: "basic" as const, note: undefined },
		{ quality: "advanced" as const, note: /anysearch 没有质量参数，quality=advanced 已按默认深度请求/ },
		{ quality: "deep" as const, note: /anysearch 没有质量参数，quality=deep 已按默认深度请求/ },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_ENVELOPE));
		t.after(() => server.close());

		const response = await service(config([anysearch(server.base)])).search({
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
