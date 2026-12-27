import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = {
	KEY_A: "key-a",
	CF_ACCOUNT_ID: "acct-1",
	TENCENTCLOUD_WSA_APIKEY: "sk-wsa-env",
};

/** 各供应商的最小成功响应，用来确认地区参数不改变结果映射。 */
const PROVIDERS = [
	{
		label: "exa",
		instance: (base: string) => ({ id: "exa", preset: "exa", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] }),
		response: { results: [{ title: "Pi 文档", url: "https://example.com/pi" }] },
	},
	{
		label: "firecrawl",
		instance: (base: string) => ({ id: "fc", preset: "firecrawl", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] }),
		response: { success: true, data: { web: [{ title: "Pi 文档", url: "https://example.com/pi" }] } },
	},
	{
		label: "tavily",
		instance: (base: string) => ({ id: "tv", preset: "tavily", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] }),
		response: { results: [{ title: "Pi 文档", url: "https://example.com/pi" }] },
	},
	{
		label: "xai",
		instance: (base: string) => ({ id: "xai", preset: "xai", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] }),
		response: {
			output: [
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "Pi 文档见 https://example.com/pi",
							annotations: [{ type: "url_citation", url: "https://example.com/pi" }],
						},
					],
				},
			],
		},
	},
	{
		label: "deepseek",
		instance: (base: string) => ({ id: "ds", preset: "deepseek", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] }),
		response: { results: [{ title: "Pi 文档", url: "https://example.com/pi" }] },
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
	{
		label: "anysearch",
		instance: (base: string) => ({ id: "any", preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] }),
		response: {
			code: 0,
			message: "success",
			data: { results: [{ title: "Pi 文档", url: "https://example.com/pi" }] },
		},
	},
	{
		label: "tencent",
		instance: (base: string) => ({
			id: "tc",
			preset: "tencent",
			mode: "sdk",
			baseUrl: base,
			keys: ["${TENCENTCLOUD_WSA_APIKEY}"],
		}),
		response: {
			Response: {
				Pages: [JSON.stringify({ title: "Pi 文档", url: "https://example.com/pi" })],
				Msg: "success",
				RequestId: "req-tc-country",
			},
		},
	},
];

/** 没有原生地区参数的四家供应商：按降级说明放行，不改 query。 */
const GAP_PROVIDERS = ["deepseek", "cloudflare", "anysearch", "tencent"];

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function service(loaded: LoadedConfig): SearchService {
	return new SearchService(loaded, new HttpClient(loaded, { env: ENV }));
}

function provider(label: string) {
	const item = PROVIDERS.find((entry) => entry.label === label);
	assert.ok(item, `缺少 ${label} 的测试配置`);
	return item;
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

test("country 非法值按请求错误拒绝不发请求，空白值按未传处理", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, provider("exa").response));
	t.after(() => server.close());

	const search = service(config([provider("exa").instance(server.base)]));
	for (const value of ["USA", "U1", " u ", "U", "美国"]) {
		const error = await rejection(search.search({ query: "pi", country: value }));
		assert.equal(error.code, "invalidRequest", value);
		assert.match(error.message, /country 必须是 ISO 3166-1 alpha-2 两字母代码/, value);
	}
	assert.equal(server.requests.length, 0);

	for (const blank of ["", "   "]) {
		await search.search({ query: "pi", country: blank });
		const body = server.requests.at(-1)?.json as Record<string, unknown>;
		assert.equal("userLocation" in body, false);
	}
	assert.equal(server.requests.length, 2);
});

test("country 规范为大写并映射到 Exa userLocation.country 与 Firecrawl country", async (t) => {
	let current = "";
	const server = await startMockServer((_request, response) => sendJson(response, 200, provider(current).response));
	t.after(() => server.close());

	current = "exa";
	const exa = service(config([provider("exa").instance(server.base)]));
	const exaResponse = await exa.search({ query: "pi", country: "jp" });
	const exaBody = server.requests[0]?.json as Record<string, unknown>;
	assert.deepEqual(exaBody.userLocation, { country: "JP" });
	assert.equal("country" in exaBody, false);
	assert.deepEqual(exaResponse.notes, []);

	current = "firecrawl";
	const firecrawl = service(config([provider("firecrawl").instance(server.base)]));
	const firecrawlResponse = await firecrawl.search({ query: "pi", country: " de " });
	assert.equal((server.requests[1]?.json as Record<string, unknown>).country, "DE");
	assert.deepEqual(firecrawlResponse.notes, []);
});

test("Exa lite 请求正文时同时发送 userLocation，地区参数不产生降级说明", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, provider("exa").response));
	t.after(() => server.close());

	const response = await service(config([provider("exa").instance(server.base)])).search({
		query: "pi",
		quality: "basic",
		contents: "markdown",
		country: "us",
	});
	const body = server.requests[0]?.json as Record<string, unknown>;
	assert.equal("type" in body, false);
	assert.deepEqual(body.userLocation, { country: "US" });
	assert.deepEqual(response.notes, ["exa 的 lite 不支持 contents.maxAgeHours，quality=basic 已按 auto 请求"]);
});

test("未传 country 时不带地区字段，也不写降级说明", async (t) => {
	for (const item of PROVIDERS) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, item.response));
		t.after(() => server.close());

		const response = await service(config([item.instance(server.base)])).search({ query: "pi" });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal("country" in body, false, item.label);
		assert.equal("userLocation" in body, false, item.label);
		assert.deepEqual(response.notes, [], item.label);
		assert.equal(response.results.length, 1, item.label);
	}
});

test("没有原生地区参数的供应商收到 country 时照常返回，只在 notes 说明降级", async (t) => {
	for (const label of GAP_PROVIDERS) {
		const item = provider(label);
		const server = await startMockServer((_request, response) => sendJson(response, 200, item.response));
		t.after(() => server.close());

		const response = await service(config([item.instance(server.base)])).search({ query: "pi", country: "us" });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal(server.requests.length, 1, label);
		assert.equal(body.query ?? body.Query, "pi", label);
		assert.equal("country" in body, false, label);
		assert.equal(response.results.length, 1, label);
		assert.deepEqual(response.notes, [`${label} 没有地区参数，country=US 已按供应商默认地区请求`], label);
	}
});

test("Tavily 的 country 只接受国家全名，不发字段并在 notes 说明降级", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, provider("tavily").response));
	t.after(() => server.close());

	const response = await service(config([provider("tavily").instance(server.base)])).search({
		query: "pi",
		country: "us",
	});
	const body = server.requests[0]?.json as Record<string, unknown>;
	assert.equal("country" in body, false);
	assert.equal(response.results.length, 1);
	assert.deepEqual(response.notes, ["tavily 的 country 只接受国家全名，country=US 已按供应商默认地区请求"]);
});

test("xAI 把 country 写进提示词，不发字段也不写 notes", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, provider("xai").response));
	t.after(() => server.close());

	const response = await service(config([provider("xai").instance(server.base)])).search({
		query: "pi",
		country: "jp",
	});
	const body = server.requests[0]?.json as Record<string, unknown>;
	assert.equal("country" in body, false);
	assert.equal("userLocation" in body, false);
	const input = (body.input as { content: string }[])[0]?.content ?? "";
	assert.match(input, /pi/);
	assert.match(input, /结果优先考虑 JP 地区。/);
	assert.deepEqual(response.notes, []);
	assert.equal(response.results.length, 1);
});

test("country 不改变换实例行为，降级后的实例照常带地区降级说明", async (t) => {
	const broken = await startMockServer((_request, response) => sendJson(response, 500, { detail: "boom" }));
	const working = await startMockServer((_request, response) => sendJson(response, 200, provider("anysearch").response));
	t.after(() => broken.close());
	t.after(() => working.close());

	const loaded = config(
		[
			{ id: "fc", preset: "firecrawl", mode: "sdk", baseUrl: broken.base, keys: ["${KEY_A}"] },
			{ id: "any", preset: "anysearch", mode: "sdk", baseUrl: working.base, keys: [] },
		],
		{ defaultChain: ["fc", "any"] },
	);
	const response = await service(loaded).search({ query: "pi", country: "jp" });

	assert.equal(broken.requests.length, 1);
	assert.equal(working.requests.length, 1);
	assert.deepEqual((working.requests[0]?.json as Record<string, unknown>).query, "pi");
	assert.equal(response.instance, "any");
	assert.equal(response.degraded, true);
	assert.match(response.notes.join("；"), /anysearch 没有地区参数，country=JP 已按供应商默认地区请求/);
});
