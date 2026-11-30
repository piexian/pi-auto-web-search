import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { resolveConfig, type ConfigFile, type LoadedConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import { SearchService } from "../src/search-service.ts";
import { parseTencentCredential } from "../src/tencent-sign.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const ENV: NodeJS.ProcessEnv = {
	TENCENTCLOUD_SECRET_ID: "id-env",
	TENCENTCLOUD_SECRET_KEY: "key-env",
	TENCENTCLOUD_SESSION_TOKEN: "token-env",
};

/** 固定时间戳（epoch 秒），签名与请求头都用它，便于独立重算。 */
const FIXED_SECONDS = 1_700_000_000;

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function tencent(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: "tc",
		preset: "tencent",
		mode: "sdk",
		baseUrl: base,
		keys: ["${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}"],
		...overrides,
	};
}

function service(loaded: LoadedConfig): SearchService {
	const client = new HttpClient(loaded, { env: ENV, clock: () => FIXED_SECONDS * 1000 });
	return new SearchService(loaded, client);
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

function sha256Hex(data: string): string {
	return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
	return createHmac("sha256", key).update(data, "utf8").digest();
}

/** 按官方 TC3 文档独立重算 Authorization，不复用实现里的函数。 */
function expectedAuthorization(request: {
	method: string;
	url: string;
	body: string;
	timestamp: number;
	secretId: string;
	secretKey: string;
}): string {
	const url = new URL(request.url);
	const date = new Date(request.timestamp * 1000).toISOString().slice(0, 10);
	const scope = `${date}/wsa/tc3_request`;
	const canonicalRequest = [
		request.method,
		url.pathname,
		url.search.slice(1),
		`content-type:application/json\nhost:${url.host}\n`,
		"content-type;host",
		sha256Hex(request.body),
	].join("\n");
	const stringToSign = [
		"TC3-HMAC-SHA256",
		String(request.timestamp),
		scope,
		sha256Hex(canonicalRequest),
	].join("\n");
	const kDate = hmac(`TC3${request.secretKey}`, date);
	const kService = hmac(kDate, "wsa");
	const kSigning = hmac(kService, "tc3_request");
	const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
	return `TC3-HMAC-SHA256 Credential=${request.secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`;
}

const PAGES = [
	JSON.stringify({
		title: "元宝搜索文档",
		url: "https://cloud.tencent.com/document/product/1806/121811",
		passage: "标准摘要",
		content: "动态摘要",
		date: "2025-05-08",
		score: 0.93,
	}),
	"{不是 JSON",
	JSON.stringify({ title: "缺少地址", passage: "跳过" }),
];

const SEARCH_RESPONSE = {
	Response: {
		Query: "元宝搜索",
		Pages: PAGES,
		Version: "standard",
		Msg: "success",
		RequestId: "req-tc-1",
	},
};

test("搜索请求带 TC3 签名与 X-TC 头，Pages 映射并带回嵌套 RequestId", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const search = service(config([tencent(server.base, { token: "${TENCENTCLOUD_SESSION_TOKEN}" })]));
	const response = await search.search({ query: "元宝搜索", limit: 3 });

	const request = server.requests[0];
	assert.ok(request);
	assert.equal(request.method, "POST");
	assert.equal(request.path, "/");
	assert.equal(request.headers["x-tc-action"], "SearchPro");
	assert.equal(request.headers["x-tc-version"], "2025-05-08");
	assert.equal(request.headers["x-tc-timestamp"], String(FIXED_SECONDS));
	assert.equal(request.headers["x-tc-token"], "token-env");
	assert.equal(request.headers["content-type"], "application/json");
	assert.equal(request.headers.host, new URL(server.base).host);
	assert.deepEqual(request.json, { Query: "元宝搜索", Cnt: 10, Mode: 0 });

	const authorization = request.headers.authorization ?? "";
	assert.equal(
		authorization,
		expectedAuthorization({
			method: "POST",
			url: `${server.base}/`,
			body: request.body,
			timestamp: FIXED_SECONDS,
			secretId: "id-env",
			secretKey: "key-env",
		}),
	);
	assert.doesNotMatch(authorization, /key-env/);

	assert.equal(response.requestId, "req-tc-1");
	assert.equal(response.results.length, 1);
	const hit = response.results[0];
	assert.ok(hit);
	assert.equal(hit.title, "元宝搜索文档");
	assert.equal(hit.url, "https://cloud.tencent.com/document/product/1806/121811");
	assert.equal(hit.snippet, "标准摘要");
	assert.equal(hit.content, "动态摘要");
	assert.equal(hit.date, "2025-05-08");
	assert.equal(hit.score, 0.93);
	assert.match(response.notes.join(" "), /10 条档位/);
});

test("limit 越过 10 条按 20 条档位请求，域名、时效与摘要开关按参数映射", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());
	const search = service(config([tencent(server.base)]));

	await search.search({ query: "第一", limit: 15, domains: ["example.com"], freshness: "month", contents: "summary" });
	assert.deepEqual(server.requests[0]?.json, {
		Query: "第一",
		Cnt: 20,
		Mode: 0,
		Site: "example.com",
		Freshness: "m1",
		Switch: "open_summary",
	});

	await search.search({ query: "第二", limit: 20, excludeDomains: ["a.com", "b.com"], freshness: "day" });
	assert.deepEqual(server.requests[1]?.json, {
		Query: "第二",
		Cnt: 20,
		Mode: 0,
		Site: "exclude:a.com|b.com",
		Freshness: "d1",
	});

	await search.search({ query: "第三", limit: 10, freshness: "year", contents: "none" });
	assert.deepEqual(server.requests[2]?.json, { Query: "第三", Cnt: 10, Freshness: "y1", Mode: 0 });
	await search.search({ query: "第四", limit: 10, freshness: "week" });
	assert.deepEqual(server.requests[3]?.json, { Query: "第四", Cnt: 10, Freshness: "d7", Mode: 0 });
});

test("业务错误按码分类并保留 RequestId", async (t) => {
	const server = await startMockServer((request, response) => {
		const code = request.body.includes("限流") ? "RequestLimitExceeded" : "UnauthorizedOperation";
		sendJson(response, 200, {
			Response: {
				Error: { Code: code, Message: "调用失败" },
				RequestId: code === "RequestLimitExceeded" ? "req-rate" : "req-auth",
			},
		});
	});
	t.after(() => server.close());
	const search = service(config([tencent(server.base)]));

	const rateLimit = await rejection(search.search({ query: "限流" }));
	assert.equal(rateLimit.code, "rateLimit");
	assert.equal(rateLimit.status, 200);
	assert.equal(rateLimit.requestId, "req-rate");
	assert.match(rateLimit.message, /RequestLimitExceeded/);

	const auth = await rejection(search.search({ query: "鉴权" }));
	assert.equal(auth.code, "auth");
	assert.equal(auth.requestId, "req-auth");
});

test("不支持或超限的参数在发请求前就被拒绝", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());
	const search = service(config([tencent(server.base)]));

	const cases: { label: string; request: Parameters<SearchService["search"]>[0] }[] = [
		{ label: "多个 domains", request: { query: "q", instance: "tc", domains: ["a.com", "b.com"] } },
		{
			label: "domains 与 excludeDomains 同时使用",
			request: { query: "q", instance: "tc", domains: ["a.com"], excludeDomains: ["b.com"] },
		},
		{
			label: "超过 5 个 excludeDomains",
			request: { query: "q", instance: "tc", excludeDomains: ["a", "b", "c", "d", "e", "f"] },
		},
		{ label: "answer", request: { query: "q", instance: "tc", answer: true } },
		{ label: "contents=markdown", request: { query: "q", instance: "tc", contents: "markdown" } },
	];

	for (const item of cases) {
		const error = await rejection(search.search(item.request));
		assert.equal(error.code, "invalidRequest", item.label);
		assert.match(error.message, /不支持/, item.label);
	}
	assert.equal(server.requests.length, 0);

	// 默认链上的实例被跳过，链空后直接报出跳过原因，不发请求。
	const skipped = await rejection(search.search({ query: "q", domains: ["a.com", "b.com"] }));
	assert.equal(skipped.code, "invalidRequest");
	assert.match(skipped.message, /不支持 多个 domains/);
	assert.equal(server.requests.length, 0);
});

test("凭证格式错误时报 invalidRequest 且不回显凭证，也不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const loaded = config([tencent(server.base)]);
	const instance = loaded.instances[0];
	assert.ok(instance);
	const client = new HttpClient(loaded, { env: ENV, clock: () => FIXED_SECONDS * 1000 });

	const broken = { ...instance, keys: ["plain-secret-value"] };
	const error = await rejection(
		client.request({
			instance: broken,
			path: "search",
			method: "POST",
			body: { Query: "q" },
			tc: { action: "SearchPro", version: "2025-05-08" },
		}),
	);
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /SecretId:SecretKey/);
	assert.doesNotMatch(error.message, /plain-secret-value/);

	const missingAction = await rejection(
		client.request({ instance, path: "search", method: "POST", body: { Query: "q" } }),
	);
	assert.equal(missingAction.code, "invalidRequest");
	assert.match(missingAction.message, /action/);
	assert.equal(server.requests.length, 0);

	assert.deepEqual(parseTencentCredential("id:key"), { secretId: "id", secretKey: "key" });
	assert.equal(parseTencentCredential("only-id"), undefined);
	assert.equal(parseTencentCredential(":key"), undefined);
});

test("默认链只进搜索，抓取报不支持且不发请求", async (t) => {
	const server = await startMockServer((request, response) => sendJson(response, 200, SEARCH_RESPONSE));
	t.after(() => server.close());

	const loaded = config([tencent(server.base)]);
	assert.deepEqual(loaded.searchChain, ["tc"]);
	assert.deepEqual(loaded.fetchChain, []);

	const search = service(loaded);
	const error = await rejection(search.extract({ url: "https://example.com/page", instance: "tc" }));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /抓取/);
	assert.equal(server.requests.length, 0);

	const unconfigured = config([{ id: "tc", preset: "tencent", keys: [] }]);
	assert.equal(unconfigured.instances[0]?.status, "unconfigured");
	assert.deepEqual(unconfigured.searchChain, []);
	const noInstance = await rejection(service(unconfigured).search({ query: "q" }));
	assert.equal(noInstance.code, "invalidRequest");
});

test("签名头固定时间下可复现，token 不参与签名", async () => {
	const { tencentSignedHeaders } = await import("../src/tencent-sign.ts");
	const input = {
		method: "POST",
		url: "https://wsa.tencentcloudapi.com/",
		body: JSON.stringify({ Query: "元宝" }),
		secretId: "AKIDexample",
		secretKey: "secretexample",
		timestamp: FIXED_SECONDS,
	};
	const plain = tencentSignedHeaders(input);
	const withToken = tencentSignedHeaders({ ...input, token: "session-token" });

	assert.equal(plain.Authorization, withToken.Authorization);
	assert.equal(plain["X-TC-Action"], "SearchPro");
	assert.equal(plain["X-TC-Version"], "2025-05-08");
	assert.equal(plain["X-TC-Timestamp"], String(FIXED_SECONDS));
	assert.equal(plain.Host, "wsa.tencentcloudapi.com");
	assert.equal(plain["Content-Type"], "application/json");
	assert.equal(withToken["X-TC-Token"], "session-token");
	assert.equal(plain["X-TC-Token"], undefined);
	assert.equal(
		plain.Authorization,
		expectedAuthorization({
			method: "POST",
			url: input.url,
			body: input.body,
			timestamp: FIXED_SECONDS,
			secretId: input.secretId,
			secretKey: input.secretKey,
		}),
	);
});

test("sourceMode 映射官方 Mode，不传时保持公开网页默认", async (t) => {
	const cases = [
		{ sourceMode: undefined, mode: 0, label: "不传" },
		{ sourceMode: "public" as const, mode: 0, label: "public" },
		{ sourceMode: "authoritative" as const, mode: 1, label: "authoritative" },
		{ sourceMode: "mixed" as const, mode: 2, label: "mixed" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		await service(config([tencent(server.base)])).search({
			query: "元宝搜索",
			limit: 3,
			sourceMode: item.sourceMode,
		});
		assert.deepEqual(server.requests[0]?.json, { Query: "元宝搜索", Cnt: 10, Mode: item.mode }, item.label);
	}
});

test("quality 只影响搜索深度，不改 Mode 并在 notes 说明降级", async (t) => {
	const cases = [
		{ quality: "basic" as const, note: undefined },
		{ quality: "advanced" as const, note: /tencent 没有质量参数，quality=advanced 已按默认深度请求/ },
		{ quality: "deep" as const, note: /tencent 没有质量参数，quality=deep 已按默认深度请求/ },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		const response = await service(config([tencent(server.base)])).search({
			query: "元宝搜索",
			limit: 3,
			quality: item.quality,
		});
		assert.deepEqual(server.requests[0]?.json, { Query: "元宝搜索", Cnt: 10, Mode: 0 }, item.quality);
		const qualityNotes = response.notes.filter((note) => note.includes("没有质量参数"));
		if (item.note) assert.match(qualityNotes.join("；"), item.note, item.quality);
		else assert.deepEqual(qualityNotes, [], item.quality);
	}
});

test("topic=news 映射官方 Industry，general 与不传都不带该字段", async (t) => {
	const cases = [
		{ topic: undefined, industry: undefined, label: "不传" },
		{ topic: "general" as const, industry: undefined, label: "general" },
		{ topic: "news" as const, industry: "news", label: "news" },
	];
	for (const item of cases) {
		const server = await startMockServer((_request, response) => sendJson(response, 200, SEARCH_RESPONSE));
		t.after(() => server.close());

		await service(config([tencent(server.base)])).search({ query: "元宝搜索", limit: 3, topic: item.topic });
		const body = server.requests[0]?.json as Record<string, unknown>;
		assert.equal(body.Industry, item.industry, item.label);
		assert.equal(body.Mode, 0, item.label);
	}
});
