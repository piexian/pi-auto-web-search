import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

const SEARCH_RESPONSE = {
	success: true,
	data: {
		web: [
			{
				title: "Firecrawl source",
				url: "https://example.com/firecrawl",
				description: "Short description of the page.",
				markdown: "# Firecrawl source\n\nFull markdown.",
			},
		],
	},
	warning: null,
	id: "firecrawl-job-1",
	creditsUsed: 2,
};

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function firecrawl(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "firecrawl", preset: "firecrawl", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"], ...overrides };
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

	const response = await service(config([firecrawl(server.base)])).search({
		query: "node 26",
		limit: 5,
		domains: ["example.com"],
		freshness: "day",
		contents: "markdown",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/v2/search");
	assert.equal(request.headers.authorization, "Bearer key-a");
	assert.deepEqual(request.json, {
		query: "node 26",
		limit: 5,
		sources: ["web"],
		includeDomains: ["example.com"],
		tbs: "qdr:d",
		scrapeOptions: { formats: ["markdown"], maxAge: 0 },
	});

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "Firecrawl source");
	assert.equal(result.url, "https://example.com/firecrawl");
	assert.equal(result.snippet, "Short description of the page.");
	assert.equal(result.content, "# Firecrawl source\n\nFull markdown.");
	assert.equal(result.instance, "firecrawl");
	assert.equal(result.providerUsed, "firecrawl");
	assert.deepEqual(response.notes, []);
});

test("success: false 按业务失败处理并保留错误码", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { success: false, code: "UNKNOWN_ERROR", error: "Request timed out" }),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([firecrawl(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "invalidRequest");
	assert.equal(error.status, 200);
	assert.match(error.message, /UNKNOWN_ERROR/);
	assert.match(error.message, /Request timed out/);
});

test("版本接口 401 保留状态码与 x-request-id", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 401, { success: false, error: "Unauthorized: Invalid token" }, { "x-request-id": "fc-req-9" }),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([firecrawl(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 401);
	assert.equal(error.requestId, "fc-req-9");
	assert.match(error.message, /Invalid token/);
	assert.doesNotMatch(error.message, /key-a/);
});

test("scrape 请求固定 url、markdown 格式与实时 maxAge", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			success: true,
			data: { markdown: "Extracted markdown.", metadata: { title: "Example page" } },
		}),
	);
	t.after(() => server.close());

	const response = await service(config([firecrawl(server.base)])).extract({ url: "https://example.com/a" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v2/scrape");
	assert.deepEqual(request.json, { url: "https://example.com/a", formats: ["markdown"], maxAge: 0 });
	assert.equal(response.title, "Example page");
	assert.equal(response.content, "Extracted markdown.");
	assert.equal(response.instance, "firecrawl");
});

test("scrape text 仍请求 markdown，正文取 data.markdown", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			success: true,
			data: { markdown: "Extracted markdown.", metadata: { title: "Example page" } },
		}),
	);
	t.after(() => server.close());

	const response = await service(config([firecrawl(server.base)])).extract({
		url: "https://example.com/a",
		format: "text",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v2/scrape");
	assert.deepEqual(request.json, { url: "https://example.com/a", formats: ["markdown"], maxAge: 0 });
	assert.equal(response.content, "Extracted markdown.");
});

test("scrape html 请求 formats 为 html，正文取 data.html", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			success: true,
			data: { html: "<p>Hello</p>", metadata: { title: "Example page" } },
		}),
	);
	t.after(() => server.close());

	const response = await service(config([firecrawl(server.base)])).extract({
		url: "https://example.com/a",
		format: "html",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v2/scrape");
	assert.deepEqual(request.json, { url: "https://example.com/a", formats: ["html"], maxAge: 0 });
	assert.equal(response.title, "Example page");
	assert.equal(response.content, "<p>Hello</p>");
});

test("scrape json 请求带 schema 的 json format，正文为紧凑 JSON", async (t) => {
	const schema = { type: "object", properties: { title: { type: "string" } } };
	const extracted = { title: "Example", tags: ["a", "b"] };
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			success: true,
			data: { json: extracted, metadata: { title: "Example page" } },
		}),
	);
	t.after(() => server.close());

	const response = await service(config([firecrawl(server.base)])).extract({
		url: "https://example.com/a",
		format: "json",
		schema,
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/v2/scrape");
	assert.deepEqual(request.json, {
		url: "https://example.com/a",
		formats: [{ type: "json", schema }],
		maxAge: 0,
	});
	assert.equal(response.title, "Example page");
	assert.equal(response.content, JSON.stringify(extracted));
});

test("scrape links 请求 formats 为 links，正文为 JSON 数组", async (t) => {
	const cases = [
		{ label: "非空", links: ["https://example.com/a", "https://example.com/b"] },
		{ label: "空数组", links: [] },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) =>
			sendJson(response, 200, {
				success: true,
				data: { links: item.links, metadata: { title: "Example page" } },
			}),
		);
		t.after(() => server.close());

		const response = await service(config([firecrawl(server.base)])).extract({
			url: "https://example.com/a",
			format: "links",
		});
		const request = server.requests[0];
		assert.ok(request, item.label);
		assert.equal(request.path, "/v2/scrape", item.label);
		assert.deepEqual(request.json, { url: "https://example.com/a", formats: ["links"], maxAge: 0 }, item.label);
		assert.equal(response.title, "Example page", item.label);
		assert.equal(response.content, JSON.stringify(item.links), item.label);
	}
});

test("map 请求 /v2/map，body 只有 url 与 limit，links 含 title", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			success: true,
			links: [
				{ url: "https://example.com/", title: "Home", description: "Start here" },
				{ url: "https://example.com/about", title: "About" },
			],
		}),
	);
	t.after(() => server.close());

	const response = await service(config([firecrawl(server.base)])).map({
		url: "https://example.com/",
		limit: 20,
		instructions: "find docs",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/v2/map");
	assert.deepEqual(request.json, { url: "https://example.com/", limit: 20 });
	assert.equal("search" in (request.json as object), false);
	assert.deepEqual(response.links, [
		{ url: "https://example.com/", title: "Home", description: "Start here" },
		{ url: "https://example.com/about", title: "About" },
	]);
	assert.match(response.notes.join("；"), /firecrawl 没有 instructions，已按默认站点地图请求/);
});

test("scrape 缺对应字段时失败，不返回其它格式正文", async (t) => {
	const others = {
		markdown: "Extracted markdown.",
		html: "<p>Hello</p>",
		json: { title: "Example" },
		links: ["https://example.com/a"],
	};
	const cases = [
		{ format: "markdown" as const },
		{ format: "html" as const },
		{ format: "json" as const, schema: { type: "object" } },
		{ format: "links" as const },
	];
	for (const item of cases) {
		const data = { ...others, metadata: { title: "Example page" } } as Record<string, unknown>;
		delete data[item.format];
		const server = await startMockServer((_request, response) => sendJson(response, 200, { success: true, data }));
		t.after(() => server.close());

		const error = await rejection(
			service(config([firecrawl(server.base)])).extract({
				url: "https://example.com/a",
				format: item.format,
				schema: item.schema,
			}),
		);
		assert.equal(error.code, "network", item.format);
		assert.equal(error.status, 200, item.format);
		assert.match(error.message, new RegExp(`firecrawl 抓取未返回 ${item.format}`), item.format);
		assert.doesNotMatch(error.message, /Extracted markdown|<p>Hello<\/p>/, item.format);
	}
});

test("domains 与 excludeDomains 同时给出时不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const error = await rejection(
		service(config([firecrawl(server.base)])).search({
			query: "node 26",
			instance: "firecrawl",
			domains: ["example.com"],
			excludeDomains: ["spam.example"],
		}),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /includeDomains|excludeDomains/);
	assert.equal(server.requests.length, 0);
});

test("quality 没有对应字段，advanced 与 deep 照常请求并在 notes 说明", async (t) => {
	const cases = [
		{ quality: "basic" as const, note: undefined },
		{ quality: "advanced" as const, note: /firecrawl 没有质量参数，quality=advanced 已按默认深度请求/ },
		{ quality: "deep" as const, note: /firecrawl 没有质量参数，quality=deep 已按默认深度请求/ },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([firecrawl(server.base)])).search({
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

const NEWS_RESPONSE = {
	success: true,
	data: {
		news: [
			{
				title: "Node 26 released",
				url: "https://example.com/news/node-26",
				snippet: "Node 26 ships today.",
				date: "2026-06-01T00:00:00.000Z",
				position: 1,
				markdown: "# Node 26\n\nNews body.",
			},
		],
	},
};

test("topic=news 请求官方 news 源并映射标题、摘要与时间", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, NEWS_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([firecrawl(server.base)])).search({
		query: "node 26",
		limit: 3,
		topic: "news",
		contents: "markdown",
	});

	assert.deepEqual(server.requests[0]?.json, {
		query: "node 26",
		limit: 3,
		sources: ["news"],
		scrapeOptions: { formats: ["markdown"], maxAge: 0 },
	});
	assert.deepEqual(response.results.map(({ instance, providerUsed, ...hit }) => hit), [
		{
			title: "Node 26 released",
			url: "https://example.com/news/node-26",
			snippet: "Node 26 ships today.",
			content: "# Node 26\n\nNews body.",
			date: "2026-06-01T00:00:00.000Z",
		},
	]);
	assert.deepEqual(response.notes, []);
});

test("topic=general 与不传都请求 web 源", async (t) => {
	const cases = [
		{ topic: undefined, label: "不传" },
		{ topic: "general" as const, label: "general" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([firecrawl(server.base)])).search({
			query: "node 26",
			limit: 3,
			topic: item.topic,
		});
		assert.deepEqual((server.requests[0]?.json as Record<string, unknown>).sources, ["web"], item.label);
		assert.equal(response.results[0]?.url, "https://example.com/firecrawl", item.label);
	}
});

test("news 请求拿到只有 data.web 的响应时按业务失败返回", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const error = await rejection(
		service(config([firecrawl(server.base)])).search({ query: "node 26", topic: "news" }),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /firecrawl 响应缺少 data\.news/);
});
