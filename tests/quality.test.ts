import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a" };

const SEARCH_RESPONSE = {
	code: 0,
	message: "ok",
	data: { results: [{ title: "Pi 文档", url: "https://example.com/pi" }] },
};

function config(instances: Record<string, unknown>[]): LoadedConfig {
	return resolveConfig({ instances } as ConfigFile, ENV);
}

function anysearch(base: string): Record<string, unknown> {
	return { id: "main", preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] };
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

test("quality 默认 basic，请求不带未知字段也不加降级说明", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([anysearch(server.base)])).search({ query: "pi" });
	const body = server.requests[0]?.json as Record<string, unknown>;
	assert.equal(body.quality, undefined);
	assert.equal(body.quality_mode, undefined);
	assert.deepEqual(response.notes, []);
	assert.equal(response.results.length, 1);
});

test("quality 非法值按请求错误拒绝，不发请求", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const search = service(config([anysearch(server.base)]));
	const error = await rejection(search.search({ query: "pi", quality: "ultra" as never }));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /quality 必须是 basic、advanced、deep/);
	assert.equal(server.requests.length, 0);
});

test("sourceMode 非法值按请求错误拒绝，不发请求", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const error = await rejection(
		service(config([anysearch(server.base)])).search({ query: "pi", sourceMode: "official" as never }),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /sourceMode 必须是 public、authoritative、mixed/);
	assert.equal(server.requests.length, 0);
});

test("非腾讯实例收到 sourceMode 时不跳过实例，只在 notes 说明降级", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([anysearch(server.base)])).search({ query: "pi", sourceMode: "authoritative" });
	assert.equal(server.requests.length, 1);
	assert.equal(response.instance, "main");
	assert.equal((server.requests[0]?.json as Record<string, unknown>).sourceMode, undefined);
	assert.match(response.notes.join("；"), /anysearch 没有信源范围参数，sourceMode=authoritative 已按供应商默认信源请求/);
	assert.equal(response.results.length, 1);
});

test("显式实例收到 sourceMode 同样返回结果，不按不支持拒绝", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const response = await service(config([anysearch(server.base)])).search({
		query: "pi",
		instance: "main",
		sourceMode: "mixed",
	});
	assert.equal(server.requests.length, 1);
	assert.match(response.notes.join("；"), /sourceMode=mixed/);
});
