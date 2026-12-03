import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a", CF_ACCOUNT_ID: "acct-1" };

const SEARCH_RESPONSE = {
	result: {
		items: [
			{
				url: "https://example.com/salt-lake-city",
				title: "Fall in Salt Lake City",
				description: "From scenic drives to pumpkin patches.",
			},
		],
		metadata: { query: "salt lake city", requestId: "cf-websearch-1", latencyMs: 612 },
	},
	success: true,
	errors: [],
	messages: [],
};

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function cloudflare(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "cloudflare",
		preset: "cloudflare",
		mode: "sdk",
		baseUrl: `${base}/client/v4`,
		accountId: "${CF_ACCOUNT_ID}",
		keys: ["${KEY_A}"],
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

test("搜索请求构造与结果映射，accountId 进入路径", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, SEARCH_RESPONSE, { "cf-ray": "8f2b1c9d4e5f-SJC" }),
	);
	t.after(() => server.close());

	const response = await service(config([cloudflare(server.base)])).search({
		query: "salt lake city",
		instance: "cloudflare",
		limit: 5,
	});

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/client/v4/accounts/acct-1/ai/websearch/");
	assert.equal(request.headers.authorization, "Bearer key-a");
	assert.deepEqual(request.json, {
		query: "salt lake city",
		limit: 5,
		options: { gateway: { id: "default" } },
	});

	const result = response.results[0];
	assert.ok(result);
	assert.equal(result.title, "Fall in Salt Lake City");
	assert.equal(result.url, "https://example.com/salt-lake-city");
	assert.equal(result.snippet, "From scenic drives to pumpkin patches.");
	assert.equal(result.instance, "cloudflare");
	assert.equal(response.requestId, "8f2b1c9d4e5f-SJC");
});

test("success: false 按业务失败处理并带出 errors 的码与消息", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			result: null,
			success: false,
			errors: [{ code: 10000, message: "Authentication error" }],
			messages: [],
		}),
	);
	t.after(() => server.close());

	const error = await rejection(
		service(config([cloudflare(server.base)])).search({ query: "node 26", instance: "cloudflare" }),
	);
	assert.equal(error.code, "invalidRequest");
	assert.equal(error.status, 200);
	assert.match(error.message, /10000/);
	assert.match(error.message, /Authentication error/);
});

test("markdown 抓取走默认抓取链，正文取 result", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { result: "# Example page\n\nBody in markdown.", success: true, errors: [], messages: [] }),
	);
	t.after(() => server.close());

	const loaded = config([cloudflare(server.base)]);
	assert.deepEqual(loaded.fetchChain, ["cloudflare"]);

	const response = await service(loaded).extract({ url: "https://example.com/a" });
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/client/v4/accounts/acct-1/browser-rendering/markdown");
	assert.deepEqual(request.json, { url: "https://example.com/a" });
	assert.equal(response.content, "# Example page\n\nBody in markdown.");
	assert.equal(response.instance, "cloudflare");
	assert.equal(response.providerUsed, "cloudflare");
});

test("text 抓取走 markdown 端点，正文取 result", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { result: "Plain from markdown path.", success: true, errors: [], messages: [] }),
	);
	t.after(() => server.close());

	const response = await service(config([cloudflare(server.base)])).extract({
		url: "https://example.com/a",
		format: "text",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/client/v4/accounts/acct-1/browser-rendering/markdown");
	assert.deepEqual(request.json, { url: "https://example.com/a" });
	assert.equal(response.content, "Plain from markdown path.");
});

test("html 抓取走 content 端点，正文取 result", async (t) => {
	const html = "<html><body><p>Hello</p></body></html>";
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { result: html, success: true, errors: [], messages: [] }),
	);
	t.after(() => server.close());

	const response = await service(config([cloudflare(server.base)])).extract({
		url: "https://example.com/a",
		format: "html",
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/client/v4/accounts/acct-1/browser-rendering/content");
	assert.deepEqual(request.json, { url: "https://example.com/a" });
	assert.equal(response.content, html);
	assert.equal(response.instance, "cloudflare");
});

test("json 抓取走 json 端点，body 带 response_format，正文为紧凑 JSON", async (t) => {
	const schema = { type: "object", properties: { title: { type: "string" } } };
	const extracted = { title: "Example", tags: ["a", "b"] };
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, { result: extracted, success: true, errors: [], messages: [] }),
	);
	t.after(() => server.close());

	const response = await service(config([cloudflare(server.base)])).extract({
		url: "https://example.com/a",
		format: "json",
		schema,
	});
	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.path, "/client/v4/accounts/acct-1/browser-rendering/json");
	assert.deepEqual(request.json, {
		url: "https://example.com/a",
		response_format: { type: "json_schema", json_schema: schema },
	});
	assert.equal(response.content, JSON.stringify(extracted));
});

test("links 抓取走 links 端点，空数组与非空数组都成功", async (t) => {
	const cases = [
		{ label: "非空", links: ["https://example.com/a", "https://example.com/b"] },
		{ label: "空数组", links: [] },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) =>
			sendJson(response, 200, { result: item.links, success: true, errors: [], messages: [] }),
		);
		t.after(() => server.close());

		const response = await service(config([cloudflare(server.base)])).extract({
			url: "https://example.com/a",
			format: "links",
		});
		const request = server.requests[0];
		assert.ok(request, item.label);
		assert.equal(request.path, "/client/v4/accounts/acct-1/browser-rendering/links", item.label);
		assert.deepEqual(request.json, { url: "https://example.com/a" }, item.label);
		assert.equal(response.content, JSON.stringify(item.links), item.label);
	}
});

test("抓取缺对应 result 时失败", async (t) => {
	const cases = [
		{ format: "markdown" as const, result: "" },
		{ format: "html" as const, result: "" },
		{ format: "json" as const, result: null, schema: { type: "object" } },
		{ format: "links" as const, result: { url: "https://example.com/a" } },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) =>
			sendJson(response, 200, { result: item.result, success: true, errors: [], messages: [] }),
		);
		t.after(() => server.close());

		const error = await rejection(
			service(config([cloudflare(server.base)])).extract({
				url: "https://example.com/a",
				format: item.format,
				schema: item.schema,
			}),
		);
		assert.equal(error.code, "network", item.format);
		assert.equal(error.status, 200, item.format);
		assert.match(error.message, new RegExp(`cloudflare 抓取未返回 ${item.format}`), item.format);
	}
});

test("403 保留状态码与 cf-ray", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(
			response,
			403,
			{ result: null, success: false, errors: [{ code: 9109, message: "Unauthorized to access requested resource" }] },
			{ "cf-ray": "8f2b1c9d4e60-SJC" },
		),
	);
	t.after(() => server.close());

	const error = await rejection(
		service(config([cloudflare(server.base)])).search({ query: "node 26", instance: "cloudflare" }),
	);
	assert.equal(error.code, "auth");
	assert.equal(error.status, 403);
	assert.equal(error.requestId, "8f2b1c9d4e60-SJC");
	assert.match(error.message, /Unauthorized to access requested resource/);
	assert.doesNotMatch(error.message, /key-a/);
});

test("缺少 accountId 时不发请求，直接报缺字段", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const error = await rejection(
		service(config([cloudflare(server.base, { accountId: undefined })])).search({
			query: "node 26",
			instance: "cloudflare",
		}),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /accountId/);
	assert.equal(server.requests.length, 0);
});

test("quality 没有对应字段，advanced 与 deep 照常请求并在 notes 说明", async (t) => {
	const cases = [
		{ quality: "basic" as const, note: undefined },
		{ quality: "advanced" as const, note: /cloudflare 没有质量参数，quality=advanced 已按默认深度请求/ },
		{ quality: "deep" as const, note: /cloudflare 没有质量参数，quality=deep 已按默认深度请求/ },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([cloudflare(server.base)])).search({
			instance: "cloudflare",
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
