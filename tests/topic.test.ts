import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a", CF_ACCOUNT_ID: "acct-1" };

const OK_SEARCH = {
	code: 0,
	message: "success",
	data: { results: [{ title: "Pi 文档", url: "https://example.com/pi" }] },
};

/** 没有原生主题字段的三家供应商：各自的最小成功响应与实例配置。 */
const GAP_CASES = [
	{
		label: "anysearch",
		instance: (base: string) => ({ id: "any", preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] }),
		response: OK_SEARCH,
	},
	{
		label: "deepseek",
		instance: (base: string) => ({ id: "ds", preset: "deepseek", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] }),
		response: { results: [{ title: "Pi 文档", url: "https://example.com/pi", snippet: "摘要" }] },
	},
	{
		label: "cloudflare",
		instance: (base: string) => ({
			id: "cf",
			preset: "cloudflare",
			mode: "sdk",
			baseUrl: `${base}/client/v4`,
			accountId: "${CF_ACCOUNT_ID}",
			priority: 1,
			keys: ["${KEY_A}"],
		}),
		response: { success: true, result: { items: [{ title: "Pi 文档", url: "https://example.com/pi" }] } },
	},
];

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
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

test("topic 非法值按请求错误拒绝，不发请求", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => server.close());

	const search = service(config([{ id: "main", preset: "anysearch", mode: "sdk", baseUrl: server.base, keys: [] }]));
	const error = await rejection(search.search({ query: "pi", topic: "finance" as never }));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /topic 必须是 general、news/);
	assert.equal(server.requests.length, 0);
});

test("未传 topic 时不带主题字段，也不写降级说明", async (t) => {
	for (const item of GAP_CASES) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, item.response));
		t.after(() => server.close());

		const response = await service(config([item.instance(server.base)])).search({ query: "pi" });
		assert.equal("topic" in (server.requests[0]?.json as Record<string, unknown>), false, item.label);
		assert.deepEqual(response.notes, [], item.label);
		assert.equal(response.results.length, 1, item.label);
	}
});

test("topic=general 与不传等价，不带字段也不写 notes", async (t) => {
	for (const item of GAP_CASES) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, item.response));
		t.after(() => server.close());

		const response = await service(config([item.instance(server.base)])).search({ query: "pi", topic: "general" });
		assert.equal("topic" in (server.requests[0]?.json as Record<string, unknown>), false, item.label);
		assert.deepEqual(response.notes, [], item.label);
	}
});

test("没有原生主题字段的供应商收到 topic=news 时照常返回，只在 notes 说明降级", async (t) => {
	for (const item of GAP_CASES) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, item.response));
		t.after(() => server.close());

		const response = await service(config([item.instance(server.base)])).search({ query: "pi", topic: "news" });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal(server.requests.length, 1, item.label);
		assert.equal(body.query, "pi", item.label);
		assert.equal("topic" in body, false, item.label);
		assert.equal(response.results.length, 1, item.label);
		assert.deepEqual(
			response.notes.filter((note) => note.includes("没有主题参数")),
			[`${item.label} 没有主题参数，topic=news 已按通用主题请求`],
			item.label,
		);
	}
});

test("topic=news 不改变换实例行为，降级后的实例照常带主题降级说明", async (t) => {
	const broken = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	const working = await startMockServer((_request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => broken.close());
	t.after(() => working.close());

	const loaded = config(
		[
			{ id: "fc", preset: "firecrawl", mode: "sdk", baseUrl: broken.base, keys: ["${KEY_A}"] },
			{ id: "any", preset: "anysearch", mode: "sdk", baseUrl: working.base, keys: [] },
		],
		{ defaultChain: ["fc", "any"] },
	);
	const response = await service(loaded).search({ query: "pi", topic: "news" });

	assert.equal(broken.requests.length, 1);
	assert.equal(working.requests.length, 1);
	assert.deepEqual((broken.requests[0]?.json as Record<string, unknown>).sources, ["news"]);
	assert.equal((working.requests[0]?.json as Record<string, unknown>).query, "pi");
	assert.equal(response.instance, "any");
	assert.equal(response.degraded, true);
	assert.match(response.notes.join("；"), /anysearch 没有主题参数，topic=news 已按通用主题请求/);
});
