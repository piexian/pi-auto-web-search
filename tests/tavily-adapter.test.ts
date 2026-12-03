import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function tavily(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "tavily", preset: "tavily", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"], ...overrides };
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

const SEARCH_RESPONSE = {
	query: "node 26",
	answer: "Node 26 ships a smaller runtime.",
	results: [
		{
			title: "Node.js 26",
			url: "https://example.com/node",
			content: "Node 26 release summary.",
			raw_content: "# Node 26\n\nFull markdown.",
			score: 0.92,
			published_date: "Tue, 11 Mar 2025 17:00:00 GMT",
		},
	],
	request_id: "req-search-1",
};

test("搜索请求构造与结果映射", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const search = service(config([tavily(server.base)]));
	const response = await search.search({
		query: "node 26",
		limit: 5,
		domains: ["example.com"],
		excludeDomains: ["spam.example"],
		freshness: "week",
		contents: "summary",
		answer: true,
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/search");
	assert.equal(request.headers.authorization, "Bearer key-a");
	assert.deepEqual(request.json, {
		query: "node 26",
		max_results: 5,
		search_depth: "basic",
		include_answer: true,
		include_raw_content: false,
		include_domains: ["example.com"],
		exclude_domains: ["spam.example"],
		time_range: "week",
		max_age_hours: 0,
	});

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "Node.js 26");
	assert.equal(result.url, "https://example.com/node");
	assert.equal(result.snippet, "Node 26 release summary.");
	assert.equal(result.content, "Node 26 release summary.");
	assert.equal(result.date, "Tue, 11 Mar 2025 17:00:00 GMT");
	assert.equal(result.score, 0.92);
	assert.equal(result.instance, "tavily");
	assert.equal(result.providerUsed, "tavily");
	assert.equal(result.degraded, undefined);
	assert.equal(response.answer, "Node 26 ships a smaller runtime.");
	assert.equal(response.requestId, "req-search-1");
	assert.deepEqual(response.notes, []);
	assert.equal(response.degraded, false);
});

test("contents: none 不带正文，contents: markdown 取 raw_content", async (t) => {
	for (const contents of ["none", "markdown"] as const) {
		const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([tavily(server.base)])).search({
			query: "node 26",
			limit: 1,
			contents,
		});
		const request = server.requests[0];
		assert.ok(request);
		assert.equal((request.json as Record<string, unknown>).include_raw_content, contents === "markdown", contents);

		const result = response.results[0];
		assert.ok(result);
		if (contents === "none") {
			assert.equal(result.content, undefined, contents);
		} else {
			assert.equal(result.content, "# Node 26\n\nFull markdown.", contents);
		}
	}
});

test("自定义鉴权落点 body: api_key", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const search = service(config([tavily(server.base, { auth: { type: "body", name: "api_key" } })]));
	await search.search({ query: "node 26", limit: 1 });

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.headers.authorization, undefined);
	assert.equal((request.json as Record<string, unknown>).api_key, "key-a");
});

test("extract 请求只发 urls，正文取 raw_content", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			results: [{ url: "https://example.com/a", raw_content: "Extracted body." }],
			failed_results: [],
			response_time: 0.4,
			request_id: "req-extract-1",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([tavily(server.base)])).extract({ url: "https://example.com/a" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/extract");
	assert.deepEqual(request.json, { urls: ["https://example.com/a"] });
	assert.equal(response.content, "Extracted body.");
	assert.equal(response.instance, "tavily");
	assert.equal(response.requestId, "req-extract-1");
	assert.equal(response.degraded, false);
});

test("extract format=text 发官方纯文本，正文取 raw_content", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			results: [{ url: "https://example.com/a", raw_content: "Plain text body." }],
			failed_results: [],
			response_time: 0.4,
			request_id: "req-extract-text",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([tavily(server.base)])).extract({
		url: "https://example.com/a",
		format: "text",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/extract");
	assert.deepEqual(request.json, { urls: ["https://example.com/a"], format: "text" });
	assert.equal(response.content, "Plain text body.");
});

test("map 请求 /map，body 含 url 与 limit，results 映射为 links", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			base_url: "https://example.com",
			results: ["https://example.com/", "https://example.com/about"],
			response_time: 0.5,
			request_id: "req-map-1",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([tavily(server.base)])).map({
		url: "https://example.com/",
		limit: 10,
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/map");
	assert.deepEqual(request.json, { url: "https://example.com/", limit: 10 });
	assert.deepEqual(response.links, [{ url: "https://example.com/" }, { url: "https://example.com/about" }]);
	assert.equal(response.instance, "tavily");
	assert.equal(response.requestId, "req-map-1");
});

test("map 带 instructions 时写入 body", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			base_url: "https://example.com",
			results: ["https://example.com/docs"],
			response_time: 0.4,
			request_id: "req-map-2",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([tavily(server.base)])).map({
		url: "https://example.com/",
		limit: 20,
		instructions: "documentation pages",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/map");
	assert.deepEqual(request.json, {
		url: "https://example.com/",
		limit: 20,
		instructions: "documentation pages",
	});
	assert.deepEqual(response.links, [{ url: "https://example.com/docs" }]);
});

test("extract HTTP 200 仍检查 failed_results", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			results: [],
			failed_results: [{ url: "https://example.com/a", error: "Failed to retrieve content" }],
			request_id: "req-extract-2",
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([tavily(server.base)])).extract({ url: "https://example.com/a" }));
	assert.equal(error.code, "network");
	assert.equal(error.status, 200);
	assert.equal(error.requestId, "req-extract-2");
	assert.match(error.message, /Failed to retrieve content/);
});

test("401 保留状态码与 x-tavily-request-id", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 401, { detail: { error: "unauthorized" } }, { "x-tavily-request-id": "tavily-req-9" }),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([tavily(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 401);
	assert.equal(error.requestId, "tavily-req-9");
});

test("quality 映射 search_depth，deep 降级为 advanced 并写 notes", async (t) => {
	const cases = [
		{ quality: "basic" as const, depth: "basic", note: undefined },
		{ quality: "advanced" as const, depth: "advanced", note: undefined },
		{ quality: "deep" as const, depth: "advanced", note: /tavily 没有 deep 档位，已按 advanced 请求/ },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([tavily(server.base)])).search({
			query: "node 26",
			limit: 1,
			quality: item.quality,
		});
		assert.equal((server.requests[0]?.json as Record<string, unknown>).search_depth, item.depth, item.quality);
		if (item.note) assert.match(response.notes.join("；"), item.note, item.quality);
		else assert.deepEqual(response.notes, [], item.quality);
	}
});

test("搜索固定按实时抓取，max_age_hours 恒为 0", async (t) => {
	const cases = [
		{ label: "仅 query", params: {} },
		{ label: "带 freshness", params: { freshness: "day" as const } },
		{ label: "带 markdown 正文", params: { contents: "markdown" as const } },
		{ label: "deep 档位", params: { quality: "deep" as const } },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		await service(config([tavily(server.base)])).search({ query: "node 26", limit: 1, ...item.params });
		assert.equal((server.requests[0]?.json as Record<string, unknown>).max_age_hours, 0, item.label);
	}
});

test("topic 只映射官方 topic 字段，general 与不传都不发送", async (t) => {
	const cases = [
		{ topic: undefined, expected: undefined, label: "不传" },
		{ topic: "general" as const, expected: undefined, label: "general" },
		{ topic: "news" as const, expected: "news", label: "news" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		await service(config([tavily(server.base)])).search({ query: "node 26", limit: 3, topic: item.topic });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal(body.topic, item.expected, item.label);
		assert.equal(body.search_depth, "basic", item.label);
	}
});
