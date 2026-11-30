import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

const SEARCH_RESPONSE = {
	requestId: "exa-req-1",
	results: [
		{
			title: "Example source",
			url: "https://example.com/article",
			publishedDate: "2026-06-01T00:00:00.000Z",
			score: 0.87,
			summary: "Long summary of the page.",
			text: "# Example source\n\nFull markdown.",
		},
	],
};

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function exa(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "exa", preset: "exa", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"], ...overrides };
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

	const response = await service(config([exa(server.base)])).search({
		query: "node 26",
		limit: 5,
		domains: ["example.com"],
		excludeDomains: ["spam.example"],
		freshness: "week",
		contents: "markdown",
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/search");
	assert.equal(request.headers["x-api-key"], "key-a");
	assert.equal(request.headers.authorization, undefined);

	const body = request.json as Record<string, unknown>;
	const { startPublishedDate, ...rest } = body;
	assert.deepEqual(rest, {
		query: "node 26",
		numResults: 5,
		includeDomains: ["example.com"],
		excludeDomains: ["spam.example"],
		contents: { text: true, maxAgeHours: 0 },
	});
	// lite 不接受 contents.maxAgeHours，带正文时省掉 type 按 auto 请求。
	assert.equal("type" in body, false);
	const expected = Date.now() - 7 * 24 * 60 * 60 * 1000;
	assert.ok(Math.abs(Date.parse(String(startPublishedDate)) - expected) < 60_000, String(startPublishedDate));

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "Example source");
	assert.equal(result.url, "https://example.com/article");
	assert.equal(result.snippet, "Long summary of the page.");
	assert.equal(result.content, "# Example source\n\nFull markdown.");
	assert.equal(result.date, "2026-06-01T00:00:00.000Z");
	assert.equal(result.score, 0.87);
	assert.equal(result.instance, "exa");
	assert.equal(result.providerUsed, "exa");
	assert.equal(response.requestId, "exa-req-1");
	assert.equal(response.degraded, false);
	assert.match(response.notes.join("；"), /exa 的 lite 不支持 contents\.maxAgeHours，quality=basic 已按 auto 请求/);
});

test("contents 模式决定请求参数与正文来源", async (t) => {
	for (const contents of ["none", "summary"] as const) {
		const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([exa(server.base)])).search({ query: "node 26", limit: 1, contents });
		const request = server.requests[0];
		assert.ok(request);
		const body = request.json as Record<string, unknown>;

		if (contents === "summary") {
			assert.deepEqual(body.contents, { summary: { query: "node 26" }, maxAgeHours: 0 });
		} else {
			assert.equal("contents" in body, false, contents);
		}

		const result = response.results[0];
		assert.ok(result);
		assert.equal(result.content, contents === "summary" ? "Long summary of the page." : undefined, contents);
	}
});

test("401 保留状态码与上游消息，不带凭证", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 401, { error: "invalid api key" }, { "x-request-id": "exa-req-401" }),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([exa(server.base)])).search({ query: "node 26" }));
	assert.equal(error.code, "auth");
	assert.equal(error.status, 401);
	assert.equal(error.requestId, "exa-req-401");
	assert.match(error.message, /invalid api key/);
	assert.doesNotMatch(error.message, /key-a/);
});

test("显式实例拒绝 answer，不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const error = await rejection(
		service(config([exa(server.base)])).search({ query: "node 26", instance: "exa", answer: true }),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /answer/);
	assert.equal(server.requests.length, 0);
});

test("contents 抓取映射正文与标题", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			requestId: "exa-req-contents",
			results: [{ url: "https://example.com/a", title: "Example page", text: "Extracted markdown." }],
			statuses: [{ id: "https://example.com/a", status: "success" }],
		}),
	);
	t.after(() => server.close());

	const response = await service(config([exa(server.base)])).extract({ url: "https://example.com/a" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/contents");
	assert.deepEqual(request.json, { ids: ["https://example.com/a"], text: true, maxAgeHours: 0 });
	assert.equal(response.title, "Example page");
	assert.equal(response.content, "Extracted markdown.");
	assert.equal(response.requestId, "exa-req-contents");
});

test("contents 的 statuses 报错按抓取失败处理", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			requestId: "exa-req-failed",
			results: [],
			statuses: [{ id: "https://example.com/a", status: "error", error: "CRAWL_NOT_FOUND" }],
		}),
	);
	t.after(() => server.close());

	const error = await rejection(service(config([exa(server.base)])).extract({ url: "https://example.com/a" }));
	assert.equal(error.code, "network");
	assert.equal(error.status, 200);
	assert.match(error.message, /CRAWL_NOT_FOUND/);
});

test("quality 映射 type，请求正文时 lite 换成 auto 并写 notes", async (t) => {
	const cases = [
		{ quality: "basic" as const, contents: "none" as const, type: "lite", live: false },
		{ quality: "advanced" as const, contents: "none" as const, type: "auto", live: false },
		{ quality: "deep" as const, contents: "none" as const, type: "deep", live: false },
		{ quality: "basic" as const, contents: "summary" as const, type: undefined, live: true },
		{ quality: "basic" as const, contents: "markdown" as const, type: undefined, live: true },
		{ quality: "advanced" as const, contents: "markdown" as const, type: "auto", live: true },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([exa(server.base)])).search({
			query: "node 26",
			limit: 1,
			quality: item.quality,
			contents: item.contents,
		});
		const label = `${item.quality}/${item.contents}`;
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal(body.type, item.type, label);

		const contents = body.contents as Record<string, unknown> | undefined;
		assert.equal(contents?.maxAgeHours, item.live ? 0 : undefined, label);

		if (item.type === undefined) {
			assert.match(response.notes.join("；"), /lite 不支持 contents\.maxAgeHours，quality=basic 已按 auto 请求/, label);
		} else {
			assert.deepEqual(response.notes, [], label);
		}
		assert.equal(response.results.length, 1, label);
	}
});

test("topic=news 映射官方 category，general 与不传都不发送", async (t) => {
	const cases = [
		{ topic: undefined, expected: undefined, label: "不传" },
		{ topic: "general" as const, expected: undefined, label: "general" },
		{ topic: "news" as const, expected: "news", label: "news" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		await service(config([exa(server.base)])).search({ query: "node 26", limit: 3, topic: item.topic });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal(body.category, item.expected, item.label);
	}
});
