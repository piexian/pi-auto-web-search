import test from "node:test";
import assert from "node:assert/strict";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService, ToolRequestError, type SearchRequest } from "../src/search-service.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a", KEY_B: "key-b", CF_ACCOUNT_ID: "acct-1" };

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function tavily(id: string, base: string): Record<string, unknown> {
	return { id, preset: "tavily", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] };
}

function anysearch(base: string): Record<string, unknown> {
	return { id: "anysearch", preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] };
}

function firecrawl(base: string): Record<string, unknown> {
	return { id: "firecrawl", preset: "firecrawl", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] };
}

function exa(base: string): Record<string, unknown> {
	return { id: "exa", preset: "exa", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"] };
}

function cloudflare(base: string): Record<string, unknown> {
	return {
		id: "cloudflare",
		preset: "cloudflare",
		mode: "sdk",
		baseUrl: `${base}/client/v4`,
		accountId: "${CF_ACCOUNT_ID}",
		keys: ["${KEY_A}"],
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

const OK_SEARCH = {
	query: "node 26",
	results: [{ title: "Node.js 26", url: "https://example.com/node", content: "Summary." }],
	request_id: "req-ok",
};

test("不能兑现的域名过滤和正文要求在业务请求前筛除", async (t) => {
	const mixed = { domains: ["allow.example"], excludeDomains: ["deny.example"] };
	const six = Array.from({ length: 6 }, (_, index) => `site${index}.example`);
	const cases: {
		provider: "firecrawl" | "xai" | "cloudflare";
		params: Pick<SearchRequest, "domains" | "excludeDomains" | "contents">;
		reason: string;
		xSearch?: boolean;
	}[] = [
		{ provider: "firecrawl", params: mixed, reason: "domains 与 excludeDomains 同时使用" },
		{ provider: "xai", params: mixed, reason: "domains 与 excludeDomains 同时使用" },
		{ provider: "xai", params: { domains: six }, reason: "超过 5 个 domains" },
		{ provider: "xai", params: { excludeDomains: six }, reason: "超过 5 个 excludeDomains" },
		{ provider: "xai", xSearch: true, params: { domains: mixed.domains }, reason: "同时搜索 X 并按网站域名过滤" },
		{ provider: "xai", xSearch: true, params: { excludeDomains: mixed.excludeDomains }, reason: "同时搜索 X 并按网站域名过滤" },
		{ provider: "cloudflare", params: { contents: "markdown" }, reason: "contents=markdown" },
	];
	for (const { provider, params, reason, xSearch } of cases) {
		await t.test(`${provider} ${Object.keys(params).join("+")}：${reason}`, async (t) => {
			const server = await startMockServer((_request, response) => sendJson(response, 200, {
				results: [{ title: "Page", url: "https://example.com/page", raw_content: "# Page" }],
			}));
			t.after(() => server.close());
			const preferred = {
				id: "first", preset: provider, mode: "sdk", baseUrl: `${server.base}/first`,
				keys: ["${KEY_A}"], accountId: "acct", xSearch,
			};
			const search = service(config([preferred, tavily("next", `${server.base}/next`)], {
				defaultChain: ["first", "next"], failover: { enabled: false },
			}));
			const request = { query: "page", ...params };
			const byProvider = await rejection(search.search({ ...request, provider }));
			assert.ok(byProvider instanceof ToolRequestError);
			assert.ok(byProvider.publicMessage.includes(provider) && byProvider.publicMessage.includes(reason));
			assert.deepEqual(byProvider.attempts, []);
			const byInstance = await rejection(search.search({ ...request, instance: "first" }));
			assert.ok(byInstance.message.includes(`实例 first 不支持 ${reason}`));
			assert.deepEqual(byInstance.attempts, []);
			const only = service(config([preferred], { defaultChain: ["first"] }));
			const empty = await rejection(only.search(request));
			assert.ok(empty instanceof ToolRequestError && empty.publicMessage.includes(reason));
			assert.deepEqual(empty.attempts, []);
			assert.equal(server.requests.length, 0);

			const result = await search.search(request);
			assert.equal(result.instance, "next");
			assert.equal(result.degraded, false);
			assert.deepEqual(result.skipped, [`已跳过 first：不支持 ${reason}`]);
			assert.deepEqual(server.requests.map(({ path }) => path), ["/next/search"]);
			const body = server.requests[0]?.json as Record<string, unknown>;
			assert.deepEqual(body.include_domains, params.domains);
			assert.deepEqual(body.exclude_domains, params.excludeDomains);
			if (params.contents === "markdown") {
				assert.equal(body.include_raw_content, true);
				assert.equal(result.results[0]?.content, "# Page");
			}
		});
	}
});

test("链上 5xx 后换下一个实例并标记 degraded", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 500, { detail: "boom" }));
	const second = await startMockServer((request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([tavily("i1", first.base), tavily("i2", second.base)], {
		defaultChain: ["i1", "i2"],
	});
	const response = await service(loaded).search({ query: "node 26" });

	assert.equal(first.requests.length, 1);
	assert.equal(second.requests.length, 1);
	assert.equal(response.instance, "i2");
	assert.equal(response.degraded, true);
	assert.equal(response.results[0]?.instance, "i2");
	assert.equal(response.results[0]?.degraded, true);
});

test("换实例成功后 providerUsed 指向实际响应的供应商", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 500, { detail: "boom" }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, {
			code: 0,
			message: "success",
			data: { results: [{ title: "ok", url: "https://example.com/ok", snippet: "ok" }] },
		}),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([tavily("i1", first.base), anysearch(second.base)], { defaultChain: ["i1", "anysearch"] });
	const response = await service(loaded).search({ query: "node 26" });

	assert.equal(response.instance, "anysearch");
	assert.equal(response.providerUsed, "anysearch");
	assert.equal(response.degraded, true);
	assert.equal(response.results[0]?.providerUsed, "anysearch");
});

test("上游 400 默认换下一个实例；显式把 invalidRequest 放进 stopOn 时不换实例", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 400, { detail: "bad query" }));
	const second = await startMockServer((request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => first.close());
	t.after(() => second.close());

	const switched = await service(
		config([tavily("i1", first.base), tavily("i2", second.base)], { defaultChain: ["i1", "i2"] }),
	).search({ query: "node 26" });
	assert.equal(switched.instance, "i2");
	assert.equal(switched.degraded, true);
	assert.equal(first.requests.length, 1);
	assert.equal(second.requests.length, 1);

	const stopped = config([tavily("i1", first.base), tavily("i2", second.base)], {
		defaultChain: ["i1", "i2"],
		failover: { stopOn: ["invalidRequest", "aborted"] },
	});
	const error = await rejection(service(stopped).search({ query: "node 26" }));
	assert.equal(error.code, "invalidRequest");
	assert.equal(error.instance, "i1");
	assert.equal(first.requests.length, 2);
	assert.equal(second.requests.length, 1);
});

test("HTTP 200 业务失败与缺正文会自动切换到下一个供应商（搜索与抓取）", async (t) => {
	const fcFail = await startMockServer((_request, response) =>
		sendJson(response, 200, { success: false, code: "SCRAPE_TIMEOUT", error: "Request timed out" }),
	);
	const anyEmpty = await startMockServer((_request, response) =>
		sendJson(response, 200, { code: 0, message: "ok", data: { url: "https://example.com/a", content: "" } }),
	);
	const anyFail = await startMockServer((_request, response) =>
		sendJson(response, 200, { code: -1, message: "service busy" }),
	);
	const tvOk = await startMockServer((request, response) => {
		if (request.path === "/extract") {
			sendJson(response, 200, { results: [{ url: "https://example.com/a", raw_content: "Recovered body" }], failed_results: [] });
			return;
		}
		sendJson(response, 200, OK_SEARCH);
	});
	t.after(async () => {
		await fcFail.close();
		await anyEmpty.close();
		await anyFail.close();
		await tvOk.close();
	});

	// 搜索：anysearch HTTP 200 code=-1 → firecrawl HTTP 200 success=false → tavily 成功。
	const searchLoaded = config(
		[anysearch(anyFail.base), firecrawl(fcFail.base), tavily("tavily", tvOk.base)],
		{ defaultChain: ["anysearch", "firecrawl", "tavily"], failover: { stopOn: ["invalidRequest", "aborted"] } },
	);
	const searchRes = await service(searchLoaded).search({ query: "node 26" });
	assert.equal(searchRes.instance, "tavily");
	assert.equal(searchRes.degraded, true);
	assert.equal(searchRes.attempts.length, 2);

	// 抓取：firecrawl HTTP 200 success=false → anysearch 缺正文 → tavily 成功。
	const fetchLoaded = config(
		[firecrawl(fcFail.base), anysearch(anyEmpty.base), tavily("tavily", tvOk.base)],
		{ fetchChain: ["firecrawl", "anysearch", "tavily"], failover: { stopOn: ["invalidRequest", "aborted"] } },
	);
	const fetchRes = await service(fetchLoaded).extract({ url: "https://example.com/a" });
	assert.equal(fetchRes.instance, "tavily");
	assert.equal(fetchRes.degraded, true);
	assert.equal(fetchRes.content, "Recovered body");
	assert.equal(fetchRes.attempts.length, 2);
});

test("extract 在 failed_results 后换到下一个适配器", async (t) => {
	const first = await startMockServer((request, response) =>
		sendJson(response, 200, {
			results: [],
			failed_results: [{ url: "https://example.com/a", error: "Failed to retrieve content" }],
			request_id: "req-failed",
		}),
	);
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, {
			code: 0,
			message: "success",
			request_id: "req-any",
			data: { url: "https://example.com/a", title: "Example", content: "AnySearch body." },
		}),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([tavily("tavily", first.base), anysearch(second.base)], {
		fetchChain: ["tavily", "anysearch"],
	});
	const response = await service(loaded).extract({ url: "https://example.com/a" });

	assert.equal(first.requests.length, 1);
	assert.equal(second.requests.length, 1);
	assert.equal(response.instance, "anysearch");
	assert.equal(response.providerUsed, "anysearch");
	assert.equal(response.content, "AnySearch body.");
	assert.equal(response.degraded, true);
});

test("html 格式在默认抓取链上全部跳过，不发请求", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, { results: [{ raw_content: "x" }] }),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), tavily("tavily", second.base)], {
		fetchChain: ["anysearch", "tavily"],
	});
	const error = await rejection(service(loaded).extract({ url: "https://example.com/a", format: "html" }));

	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /不支持 html/);
	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 0);
});

test("指定实例不支持 html 时直接报错，不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	t.after(() => server.close());

	const error = await rejection(
		service(config([anysearch(server.base)])).extract({
			url: "https://example.com/a",
			instance: "anysearch",
			format: "html",
		}),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /实例 anysearch 不支持 html/);
	assert.equal(server.requests.length, 0);
});

test("format json 缺少 schema 时直接拒绝，不发请求", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, { results: [{ raw_content: "x" }] }),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), tavily("tavily", second.base)], {
		fetchChain: ["anysearch", "tavily"],
	});
	const error = await rejection(service(loaded).extract({ url: "https://example.com/a", format: "json" }));

	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /format json 需要 schema/);
	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 0);
});

test("schema 只能与 format=json 一起使用", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, { results: [{ raw_content: "x" }] }),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), tavily("tavily", second.base)], {
		fetchChain: ["anysearch", "tavily"],
	});
	const error = await rejection(
		service(loaded).extract({
			url: "https://example.com/a",
			format: "markdown",
			schema: { type: "object" },
		}),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /schema 只能与 format=json 一起使用/);
	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 0);
});

test("只传 schema 时按 json 跳过链上实例，不发请求", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, { results: [{ raw_content: "x" }] }),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), tavily("tavily", second.base)], {
		fetchChain: ["anysearch", "tavily"],
	});
	const error = await rejection(
		service(loaded).extract({ url: "https://example.com/a", schema: { type: "object" } }),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /不支持 json/);
	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 0);
});

test("不传 format 时默认按 markdown 抓取", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(response, 200, {
			results: [{ url: "https://example.com/a", raw_content: "Extracted body." }],
			failed_results: [],
			request_id: "req-md",
		}),
	);
	t.after(() => server.close());

	const response = await service(config([tavily("tavily", server.base)])).extract({
		url: "https://example.com/a",
	});
	assert.equal(server.requests.length, 1);
	assert.equal(response.content, "Extracted body.");
	assert.equal(response.instance, "tavily");
});

test("html 格式跳过 anysearch，由 firecrawl 抓取", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, {
			success: true,
			data: { html: "<p>Hello</p>", metadata: { title: "Example page" } },
		}),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), firecrawl(second.base)], {
		fetchChain: ["anysearch", "firecrawl"],
	});
	const response = await service(loaded).extract({ url: "https://example.com/a", format: "html" });

	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 1);
	assert.equal(second.requests[0]?.path, "/v2/scrape");
	assert.deepEqual(second.requests[0]?.json, {
		url: "https://example.com/a",
		formats: ["html"],
		maxAge: 0,
	});
	assert.equal(response.content, "<p>Hello</p>");
	assert.equal(response.title, "Example page");
	assert.equal(response.instance, "firecrawl");
	assert.equal(response.providerUsed, "firecrawl");
});

test("html 格式跳过 anysearch，由 cloudflare 抓取", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, { result: "<p>Hello</p>", success: true, errors: [], messages: [] }),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), cloudflare(second.base)], {
		fetchChain: ["anysearch", "cloudflare"],
	});
	const response = await service(loaded).extract({ url: "https://example.com/a", format: "html" });

	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 1);
	assert.ok(second.requests[0]?.path.endsWith("/browser-rendering/content"));
	assert.deepEqual(second.requests[0]?.json, { url: "https://example.com/a" });
	assert.equal(response.content, "<p>Hello</p>");
	assert.equal(response.instance, "cloudflare");
	assert.equal(response.providerUsed, "cloudflare");
});

test("map 跳过没有站点地图的实例，由 tavily 发出 /map", async (t) => {
	const first = await startMockServer((request, response) => sendJson(response, 200, { code: 0, data: { content: "x" } }));
	const second = await startMockServer((request, response) =>
		sendJson(response, 200, {
			base_url: "https://example.com",
			results: ["https://example.com/", "https://example.com/about"],
			response_time: 0.3,
			request_id: "req-map-chain",
		}),
	);
	t.after(() => first.close());
	t.after(() => second.close());

	const loaded = config([anysearch(first.base), tavily("tavily", second.base)], {
		fetchChain: ["anysearch", "tavily"],
	});
	const response = await service(loaded).map({ url: "https://example.com/" });

	assert.equal(first.requests.length, 0);
	assert.equal(second.requests.length, 1);
	assert.equal(second.requests[0]?.path, "/map");
	assert.deepEqual(second.requests[0]?.json, { url: "https://example.com/", limit: 50 });
	assert.equal(response.instance, "tavily");
	assert.equal(response.providerUsed, "tavily");
	assert.deepEqual(
		response.links.map((link) => link.url),
		["https://example.com/", "https://example.com/about"],
	);
	assert.match(response.skipped.join("；"), /已跳过 anysearch：不支持 站点地图/);
});

test("指定实例 exa 不支持站点地图且零请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, { results: [] }));
	t.after(() => server.close());

	const error = await rejection(
		service(config([exa(server.base)])).map({ url: "https://example.com/", instance: "exa" }),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /实例 exa 不支持 站点地图/);
	assert.equal(server.requests.length, 0);
});

test("未知实例直接报错，不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => server.close());

	const search = service(config([tavily("i1", server.base)]));
	const error = await rejection(search.search({ query: "node 26", instance: "nope" }));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /未知实例/);
	assert.equal(server.requests.length, 0);
});

test("limit 越界直接拒绝", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => server.close());

	const search = service(config([tavily("i1", server.base)]));
	for (const limit of [0, 21, 2.5]) {
		const error = await rejection(search.search({ query: "node 26", limit }));
		assert.equal(error.code, "invalidRequest", String(limit));
		assert.match(error.message, /limit/);
	}
	assert.equal(server.requests.length, 0);
});

test("没有可用实例时列出原因", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, OK_SEARCH));
	t.after(() => server.close());

	const loaded = config([{ ...tavily("i1", server.base), keys: ["${MISSING_KEY}"] }]);
	const error = await rejection(service(loaded).search({ query: "node 26" }));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /没有可调用的实例/);
	assert.match(error.message, /MISSING_KEY/);
	assert.equal(server.requests.length, 0);
});

test("sdk / proxy / pool 走同一传输层，pool 只用一把凭证", async (t) => {
	for (const mode of ["sdk", "proxy", "pool"] as const) {
		const server = await startMockServer((request, response) => sendJson(response, 200, OK_SEARCH));
		t.after(() => server.close());

		const loaded = config([
			{ id: "i1", preset: "tavily", mode, baseUrl: server.base, keys: ["${KEY_A}", "${KEY_B}"] },
		]);
		const response = await service(loaded).search({ query: "node 26" });

		assert.equal(response.results.length, 1, mode);
		assert.equal(server.requests.length, 1, mode);
		assert.equal(server.requests[0]?.path, "/search", mode);
		assert.equal(server.requests[0]?.headers.authorization, "Bearer key-a", mode);
	}
});

test("按 URL 去重并按 limit 截断，重复项不占名额", async (t) => {
	const server = await startMockServer((request, response) =>
		sendJson(
			response,
			200,
			{
				query: "test",
				answer: "answer-1",
				results: [
					{ title: "first A", url: "https://example.com/a", content: "A first", score: 0.9 },
					{ title: "duplicate A", url: "https://example.com/a", content: "A again", score: 0.1 },
					{ title: "first B", url: "https://example.com/b", content: "B body", score: 0.8 },
					{ title: "first C", url: "https://example.com/c", content: "C body", score: 0.7 },
				],
				request_id: "req-dedup",
			},
			{
				"x-ratelimit-limit": "10",
				"x-ratelimit-remaining": "7",
				"x-ratelimit-reset": "1767225600",
			},
		),
	);
	t.after(() => server.close());

	const response = await service(config([tavily("i1", server.base)])).search({ query: "test", limit: 2 });

	assert.deepEqual(
		response.results.map((result) => result.url),
		["https://example.com/a", "https://example.com/b"],
	);
	assert.equal(response.results.length, 2);

	const first = response.results[0];
	assert.ok(first);
	assert.equal(first.title, "first A");
	assert.equal(first.snippet, "A first");
	assert.equal(first.content, "A first");
	assert.equal(first.score, 0.9);
	assert.equal(first.instance, "i1");
	assert.equal(first.providerUsed, "tavily");
	assert.equal(first.degraded, undefined);

	assert.equal(response.instance, "i1");
	assert.equal(response.providerUsed, "tavily");
	assert.equal(response.degraded, false);
	assert.equal(response.requestId, "req-dedup");
	assert.equal(response.answer, "answer-1");
	assert.deepEqual(response.notes, []);
	assert.deepEqual(response.rateLimit, { limit: 10, remaining: 7, reset: 1767225600 });
});
