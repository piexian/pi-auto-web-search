import test from "node:test";
import assert from "node:assert/strict";
import { joinUrl } from "../src/base-url.ts";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { zhipuAdapter } from "../src/adapters/zhipu.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { ZHIPU_API_KEY: "zhipu-test-key" };

function config(instances: Record<string, unknown>[]): LoadedConfig {
	return resolveConfig({ instances } as ConfigFile, ENV);
}

function zhipu(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "zhipu", preset: "zhipu", mode: "sdk", baseUrl: base, keys: ["${ZHIPU_API_KEY}"], ...overrides };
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

function assertMessage(error: ProviderError, pattern: RegExp): void {
	const message = error.message;
	if (typeof message !== "string") {
		throw new Error("错误消息应存在");
	}
	assert.match(message, pattern);
}

const SEARCH_RESPONSE = {
	request_id: "zhipu-search-1",
	search_result: [
		{
			title: "智谱文档",
			content: "搜索结果正文。",
			link: "https://example.com/zhipu",
			media: "example.com",
			icon: "https://example.com/icon.png",
			refer: "来源",
			publish_date: "2026-12-01",
		},
	],
};

const READER_RESPONSE = {
	request_id: "zhipu-reader-1",
	reader_result: {
		content: "# 智谱文章\n\n正文内容。",
		title: "智谱文章",
		url: "https://example.com/article",
	},
};

test("搜索请求构造、Bearer 鉴权、结果映射与 request_id", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([zhipu(`${server.base}/proxy`)])).search({
		query: "智谱搜索",
		limit: 20,
		domains: ["example.com"],
		freshness: "week",
		contents: "summary",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/proxy/api/paas/v4/web_search");
	assert.equal(request.headers.authorization, "Bearer zhipu-test-key");
	assert.equal(request.headers["content-type"], "application/json");
	assert.deepEqual(request.json, {
		search_query: "智谱搜索",
		search_engine: "search_std",
		search_intent: false,
		count: 20,
		search_domain_filter: "example.com",
		search_recency_filter: "oneWeek",
		content_size: "medium",
	});

	assert.equal(response.requestId, "zhipu-search-1");
	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "智谱文档");
	assert.equal(result.url, "https://example.com/zhipu");
	assert.equal(result.snippet, "搜索结果正文。");
	assert.equal(result.content, "搜索结果正文。");
	assert.equal(result.date, "2026-12-01");
	assert.equal(result.instance, "zhipu");
	assert.equal(result.providerUsed, "zhipu");
});

test("summary 请求使用官方 content_size=medium", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { search_result: [] }));
	t.after(() => server.close());

	await service(config([zhipu(server.base)])).search({ query: "摘要", contents: "summary" });
	const request = server.requests[0];
	assert.ok(request);
	const body = request.json as Record<string, unknown>;
	assert.equal(body.content_size, "medium");
});

test("contents=markdown 在显式 provider 和默认链都预筛", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());
	const search = service(config([zhipu(server.base)]));

	const explicit = await rejection(search.search({ query: "网页正文", provider: "zhipu", contents: "markdown" }));
	assert.equal(explicit.code, "invalidRequest");
	assertMessage(explicit, /contents=markdown/);

	const defaultRoute = await rejection(search.search({ query: "网页正文", contents: "markdown" }));
	assert.equal(defaultRoute.code, "invalidRequest");
	assertMessage(defaultRoute, /contents=markdown/);
	assert.equal(server.requests.length, 0);
});

test("查询长度 70 可发送，超出 70 在显式 provider 和默认链预筛", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { search_result: [] }));
	t.after(() => server.close());
	const search = service(config([zhipu(server.base)]));
	const atLimit = "a".repeat(70);

	await search.search({ query: atLimit, provider: "zhipu" });
	const body = server.requests[0]?.json as Record<string, unknown>;
	assert.equal(body.search_query, atLimit);

	const explicit = await rejection(search.search({ query: `${atLimit}a`, provider: "zhipu" }));
	assert.equal(explicit.code, "invalidRequest");
	assertMessage(explicit, /query 超过 70 个字符/);
	const defaultRoute = await rejection(search.search({ query: `${atLimit}a` }));
	assert.equal(defaultRoute.code, "invalidRequest");
	assertMessage(defaultRoute, /query 超过 70 个字符/);
	assert.equal(server.requests.length, 1);
});

test("搜索 freshness 映射与默认 noLimit", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { search_result: [] }));
	t.after(() => server.close());

	const cases = [
		{ freshness: undefined, expected: "noLimit" },
		{ freshness: "day" as const, expected: "oneDay" },
		{ freshness: "week" as const, expected: "oneWeek" },
		{ freshness: "month" as const, expected: "oneMonth" },
		{ freshness: "year" as const, expected: "oneYear" },
	];
	for (const item of cases) {
		await service(config([zhipu(server.base)])).search({ query: "q", freshness: item.freshness });
		const body = server.requests.at(-1)?.json as Record<string, unknown>;
		assert.equal(body.search_recency_filter, item.expected, item.freshness ?? "默认");
		assert.equal(body.count, 10, item.freshness ?? "默认");
	}
});

test("count 在适配器层限制为 50", () => {
	const loaded = config([zhipu("http://127.0.0.1:1")]);
	const instance = loaded.instances[0];
	assert.ok(instance);

	const spec = zhipuAdapter.buildSearch(instance, { query: "q", limit: 75, quality: "basic" });
	assert.equal(spec.body?.count, 50);
});

test("默认和自定义反代 baseUrl 都保留智谱官方路径", () => {
	const loaded = config([{ id: "zhipu", preset: "zhipu", mode: "sdk", keys: ["${ZHIPU_API_KEY}"] }]);
	const instance = loaded.instances[0];
	assert.ok(instance);
	const searchPath = instance.paths.search;
	const readerPath = instance.paths.reader;
	if (typeof searchPath !== "string" || typeof readerPath !== "string") {
		throw new Error("智谱 preset 路径应存在");
	}
	assert.equal(joinUrl(instance.baseUrl, searchPath), "https://open.bigmodel.cn/api/paas/v4/web_search");
	assert.equal(joinUrl(instance.baseUrl, readerPath), "https://open.bigmodel.cn/api/paas/v4/reader");

	const proxyLoaded = config([zhipu("https://proxy.example.com/zhipu")]);
	const proxy = proxyLoaded.instances[0];
	assert.ok(proxy);
	assert.equal(joinUrl(proxy.baseUrl, searchPath), "https://proxy.example.com/zhipu/api/paas/v4/web_search");
	assert.equal(joinUrl(proxy.baseUrl, readerPath), "https://proxy.example.com/zhipu/api/paas/v4/reader");
});

test("domains 只接受一个包含域名，排除域名和 answer 在发请求前拒绝", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());
	const search = service(config([zhipu(server.base)]));

	for (const params of [
		{ domains: ["a.example", "b.example"] },
		{ excludeDomains: ["a.example"] },
		{ answer: true },
	]) {
		const error = await rejection(search.search({ query: "q", instance: "zhipu", ...params }));
		assert.equal(error.code, "invalidRequest");
		assertMessage(error, /不支持/);
	}
	assert.equal(server.requests.length, 0);
});

test("空 search_result 是成功的空结果", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, { request_id: "zhipu-empty-1", search_result: [] }),
	);
	t.after(() => server.close());

	const response = await service(config([zhipu(server.base)])).search({ query: "没有结果" });
	assert.deepEqual(response.results, []);
	assert.equal(response.requestId, "zhipu-empty-1");
});

test("HTTP 200 业务错误保留状态码、request_id 与供应商消息", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			request_id: "zhipu-error-1",
			error: { code: "1301", message: "搜索服务暂不可用" },
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([zhipu(server.base)])).search({ query: "q" }));
	assert.equal(error.code, "server");
	assert.equal(error.status, 200);
	assert.equal(error.requestId, "zhipu-error-1");
	assertMessage(error, /1301/);
	assertMessage(error, /搜索服务暂不可用/);
});

test("Reader 请求发送 url 和 no_cache，返回 Markdown 与 request_id", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, READER_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([zhipu(server.base)])).extract({ url: "https://example.com/article" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/api/paas/v4/reader");
	assert.equal(request.headers.authorization, "Bearer zhipu-test-key");
	assert.equal(request.headers["content-type"], "application/json");
	assert.deepEqual(request.json, { url: "https://example.com/article", no_cache: true, return_format: "markdown" });
	assert.equal(response.format, "markdown");
	assert.equal(response.title, "智谱文章");
	assert.equal(response.content, "# 智谱文章\n\n正文内容。");
	assert.equal(response.requestId, "zhipu-reader-1");
});

test("Reader text 使用原生 return_format 并保留字面 Markdown 与空白，html/json/links 不伪造", async (t) => {
	const rawText = " \t# heading\r\n\n**literal** __literal__ `code` [x](y)\n```js\n# raw\n```\n\n\n  ";
	const server = await startMockServer((_request, response) => sendJson(response, 200, {
		request_id: "zhipu-reader-text-1",
		reader_result: {
			content: rawText,
			title: "智谱文章",
			url: "https://example.com/article",
		},
	}));
	t.after(() => server.close());
	const search = service(config([zhipu(server.base)]));

	const text = await search.extract({ url: "https://example.com/article", format: "text" });
	const request = server.requests[0];
	assert.ok(request);
	assert.deepEqual(request.json, { url: "https://example.com/article", no_cache: true, return_format: "text" });
	assert.equal(text.format, "text");
	assert.equal(text.content, rawText);

	for (const format of ["html", "json", "links"] as const) {
		const request = {
			url: "https://example.com/article",
			instance: "zhipu" as const,
			format,
			...(format === "json" ? { schema: { type: "object" } } : {}),
		};
		const error = await rejection(search.extract(request));
		assert.equal(error.code, "invalidRequest");
		assertMessage(error, /不支持/);
	}
	assert.equal(server.requests.length, 1);
});

test("Reader 正文缺失按业务失败处理", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			request_id: "zhipu-reader-missing-1",
			reader_result: { title: "没有正文", url: "https://example.com/article" },
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([zhipu(server.base)])).extract({ url: "https://example.com/article" }));
	assert.equal(error.code, "network");
	assert.equal(error.status, 200);
	assert.equal(error.requestId, "zhipu-reader-missing-1");
	assertMessage(error, /未返回正文/);
});
