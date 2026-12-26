import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { MOONSHOT_API_KEY: "moonshot-test-key" };
const TWO_KEYS = ["${MOONSHOT_API_KEY}", "moonshot-test-backup"];

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function kimi(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "kimi",
		preset: "kimi",
		mode: "sdk",
		baseUrl: base,
		keys: ["${MOONSHOT_API_KEY}"],
		...overrides,
	};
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

test("Search Pro 请求构造、Bearer 鉴权、time_window 与 chunks 映射", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, {
		search_results: [{
			title: "Moonshot article",
			url: "https://example.com/article",
			snippet: "Article summary.",
			site_name: "Example",
			date: "2026-06-01",
			icon: "https://example.com/icon.png",
			chunks: [
				{ text: "First chunk.", score: 0.91 },
				{ text: "Second chunk.", score: 0.82 },
			],
		}],
	}, { "x-msh-track-id": "kimi-search-1" }));
	t.after(() => server.close());

	const response = await service(config([kimi(server.base)])).search({
		query: "Moonshot Search Pro",
		limit: 7,
		domains: ["example.com", "docs.example.com"],
		freshness: "week",
		contents: "markdown",
		quality: "deep",
		sourceMode: "authoritative",
		topic: "news",
		country: "US",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/v1/tools/search_pro");
	assert.equal(request.headers.authorization, "Bearer moonshot-test-key");
	assert.equal(request.headers["content-type"], "application/json");

	const body = request.json as Record<string, unknown>;
	assert.equal(body.text_query, "Moonshot Search Pro");
	assert.equal(body.limit, 7);
	assert.deepEqual(body.sites, ["example.com", "docs.example.com"]);
	for (const key of ["query", "domains", "excludeDomains", "freshness"]) assert.equal(key in body, false, key);
	const timeWindow = body.time_window as { start?: unknown; end?: unknown };
	assert.match(String(timeWindow.start), /^\d{4}-\d{2}-\d{2}$/);
	assert.match(String(timeWindow.end), /^\d{4}-\d{2}-\d{2}$/);
	assert.ok(Date.parse(String(timeWindow.start)) <= Date.parse(String(timeWindow.end)));

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "Moonshot article");
	assert.equal(result.url, "https://example.com/article");
	assert.equal(result.snippet, "Article summary.");
	assert.equal(result.content, "First chunk.\n\nSecond chunk.");
	assert.equal(result.date, "2026-06-01");
	assert.equal(response.requestId, "kimi-search-1");
	assert.equal(response.providerUsed, "kimi");
	assert.match(response.notes.join("；"), /kimi 没有质量参数/);
	assert.match(response.notes.join("；"), /sourceMode=authoritative/);
	assert.match(response.notes.join("；"), /topic=news/);
	assert.match(response.notes.join("；"), /country=US/);
});

test("空 search_results 返回空结果，不把空结果判成业务失败", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { search_results: [] }));
	t.after(() => server.close());

	const response = await service(config([kimi(server.base)])).search({ query: "no result", limit: 5 });
	assert.deepEqual(response.results, []);
	assert.equal(server.requests.length, 1);
});

test("HTTP 错误保留状态码、上游消息和请求标识", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(
		response,
		401,
		{ error: { type: "authentication_error", message: "Invalid Moonshot API key", code: "invalid_api_key" } },
		{ "x-msh-track-id": "kimi-http-401" },
	));
	t.after(() => server.close());

	const error = await rejection(service(config([kimi(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 401);
	assert.equal(error.requestId, "kimi-http-401");
	assert.match(error.message, /Invalid Moonshot API key/);
	assert.doesNotMatch(error.message, /moonshot-test-key/);
});

test("HTTP 200 的 error 业务失败参与统一错误分类", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(
		response,
		200,
		{ error: { type: "server_error", message: "Search backend unavailable", code: "backend_error" } },
		{ "x-msh-track-id": "kimi-business-500" },
	));
	t.after(() => server.close());

	const error = await rejection(service(config([kimi(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "server");
	assert.equal(error.status, 200);
	assert.equal(error.requestId, "kimi-business-500");
	assert.match(error.message, /Search backend unavailable/);
});

test("响应缺少 search_results 时按业务失败处理", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { result: [] }));
	t.after(() => server.close());

	const error = await rejection(service(config([kimi(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "server");
	assert.match(error.message, /缺少 search_results/);
});

test("excludeDomains 与超过 5 个 domains 在请求前拒绝", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { search_results: [] }));
	t.after(() => server.close());
	const search = service(config([kimi(server.base)]));

	for (const params of [
		{ excludeDomains: ["example.com"] },
		{ domains: ["a.example", "b.example", "c.example", "d.example", "e.example", "f.example"] },
		{ answer: true },
	]) {
		const error = await rejection(search.search({ query: "node 26", instance: "kimi", ...params }));
		assert.equal(error.code, "invalidRequest");
		assert.match(error.message, /不支持|超过 5 个 domains/);
	}
	assert.equal(server.requests.length, 0);
});

test("Fetch 请求只发 url，映射 title 与 Markdown", async (t) => {
	const server = await startMockServer((request, response) => {
		assert.equal(request.path, "/v1/tools/fetch");
		return sendJson(response, 200, {
			url: "https://example.com/article",
			title: "Example article",
			markdown: "# Example article\n\nFetched Markdown.",
		}, { "x-msh-track-id": "kimi-fetch-1" });
	});
	t.after(() => server.close());

	const response = await service(config([kimi(server.base)])).extract({ url: "https://example.com/article" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.deepEqual(request.json, { url: "https://example.com/article" });
	assert.equal(request.headers.authorization, "Bearer moonshot-test-key");
	assert.equal(request.headers["content-type"], "application/json");
	assert.equal(response.title, "Example article");
	assert.equal(response.content, "# Example article\n\nFetched Markdown.");
	assert.equal(response.requestId, "kimi-fetch-1");
	assert.equal(response.format, "markdown");
});

test("Fetch 缺少 Markdown 时按抓取业务失败处理", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { url: "https://example.com/article" }));
	t.after(() => server.close());

	const error = await rejection(service(config([kimi(server.base)])).extract({ url: "https://example.com/article" }));
	assert.equal(error.code, "network");
	assert.match(error.message, /未返回 Markdown 正文/);
});

test("html、json 与 links 不会发给只支持 Markdown 的 Kimi Fetch", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { markdown: "page" }));
	t.after(() => server.close());
	const fetch = service(config([kimi(server.base)]));

	for (const request of [
		{ format: "html" as const },
		{ format: "json" as const, schema: { type: "object" } },
		{ format: "links" as const },
	]) {
		const error = await rejection(fetch.extract({ url: "https://example.com/article", instance: "kimi", ...request }));
		assert.equal(error.code, "invalidRequest");
		assert.match(error.message, /已跳过|不支持/);
	}
	assert.equal(server.requests.length, 0);
});

test("Kimi Fetch 的 security_risk 只请求一次，不轮换或冷却密钥", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(
		response,
		403,
		{ error: { type: "security_risk", message: "URL blocked by Kimi security policy" } },
		{ "x-msh-track-id": "kimi-blocked" },
	));
	t.after(() => server.close());

	const client = service(config([kimi(server.base, { keys: TWO_KEYS })]));
	const error = await rejection(client.extract({ url: "https://example.com/article" }));
	assert.equal(error.code, "invalidRequest");
	assert.equal(error.status, 403);
	assert.equal(error.requestId, "kimi-blocked");
	assert.match(error.message, /URL blocked by Kimi security policy/);
	assert.doesNotMatch(error.message, /moonshot-test-/);
	assert.deepEqual(server.requests.map((request) => request.path), ["/v1/tools/fetch"]);
	assert.deepEqual(client.poolState("kimi").map((key) => key.cooling), [false, false]);
});

test("Kimi Fetch 普通 403 冷却第一把密钥并使用第二把重试", async (t) => {
	const server = await startMockServer((request, response) => {
		if (request.headers.authorization === `Bearer ${ENV.MOONSHOT_API_KEY}`) {
			return sendJson(response, 403, { error: { type: "permission_denied", code: "security_risk" } });
		}
		sendJson(response, 200, { markdown: "page" }, { "x-msh-track-id": "kimi-retry" });
	});
	t.after(() => server.close());

	const client = service(config([kimi(server.base, { keys: TWO_KEYS })]));
	const result = await client.extract({ url: "https://example.com/article" });
	assert.equal(server.requests.length, 2);
	assert.ok(server.requests[1]?.headers.authorization === `Bearer ${TWO_KEYS[1]}`);
	assert.deepEqual(client.poolState("kimi").map((key) => key.reason), ["AUTH", undefined]);
	assert.equal(result.requestId, "kimi-retry");
	assert.equal(result.content, "page");
});

test("Kimi 搜索与抓取 paths 相同时按 operation 分类 403", async (t) => {
	const paths = { search: "/same", fetch: "/same" };
	const searchServer = await startMockServer((_request, response) => sendJson(
		response,
		403,
		{ error: { type: "security_risk", message: "URL blocked by Kimi security policy" } },
		{ "x-msh-track-id": "kimi-same-search" },
	));
	const fetchServer = await startMockServer((_request, response) => sendJson(
		response,
		403,
		{ error: { type: "security_risk", message: "URL blocked by Kimi security policy" } },
		{ "x-msh-track-id": "kimi-same-fetch" },
	));
	t.after(async () => {
		await searchServer.close();
		await fetchServer.close();
	});

	const search = service(config([kimi(searchServer.base, { keys: TWO_KEYS, paths })]));
	const searchError = await rejection(search.search({ query: "node 26" }));
	assert.equal(searchError.code, "auth");
	assert.equal(searchError.status, 403);
	assert.equal(searchError.requestId, "kimi-same-search");
	assert.equal(searchServer.requests.length, 2);
	assert.deepEqual(searchServer.requests.map((request) => request.path), ["/same", "/same"]);
	assert.deepEqual(search.poolState("kimi").map((key) => key.reason), ["AUTH", "AUTH"]);
	assert.doesNotMatch(searchError.message, /moonshot-test-/);

	const fetch = service(config([kimi(fetchServer.base, { keys: TWO_KEYS, paths })]));
	const fetchError = await rejection(fetch.extract({ url: "https://example.com/article" }));
	assert.equal(fetchError.code, "invalidRequest");
	assert.equal(fetchError.status, 403);
	assert.equal(fetchError.requestId, "kimi-same-fetch");
	assert.equal(fetchServer.requests.length, 1);
	assert.deepEqual(fetchServer.requests.map((request) => request.path), ["/same"]);
	assert.deepEqual(fetch.poolState("kimi").map((key) => key.cooling), [false, false]);
	assert.doesNotMatch(fetchError.message, /moonshot-test-/);
});

test("Kimi 搜索和抓取的 429 只在 error.type 或 error.code 表示配额耗尽时归为 quota", async (t) => {
	const cases = [
		[{ type: "exceeded_current_quota_error" }, "quota", "QUOTA"],
		[{ code: "exceeded_current_quota_error" }, "quota", "QUOTA"],
		[{ type: "rate_limit_reached_error" }, "rateLimit", "RATE_LIMIT"],
	] as const;

	for (const [detail, expected, reason] of cases) {
		const server = await startMockServer((_request, response) => sendJson(
			response, 429, { error: detail }, { "x-msh-track-id": "kimi-429" },
		));
		t.after(() => server.close());

		for (const operation of ["search", "fetch"]) {
			const client = service(config([kimi(server.base)]));
			const error = await rejection(operation === "search"
				? client.search({ query: "node 26" })
				: client.extract({ url: "https://example.com/article" }));
			assert.equal(error.code, expected, operation);
			assert.equal(error.status, 429);
			assert.equal(error.requestId, "kimi-429");
			assert.doesNotMatch(error.message, /moonshot-test-/);
			assert.equal(client.poolState("kimi")[0]?.reason, reason);
		}
	}
});
