import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveConfig, type ConfigFile, type LoadedConfig, type ResolvedInstance } from "../src/config.ts";
import { UsageStore } from "../src/key-quota.ts";
import {
	HttpClient,
	ProviderError,
	classifyStatus,
	parseRetryAfter,
	type RequestSpec,
} from "../src/http.ts";

const ENV: NodeJS.ProcessEnv = { KEY_A: "key-a", KEY_B: "key-b" };

interface RecordedRequest {
	method: string;
	url: URL;
	headers: IncomingMessage["headers"];
	body: string;
}

interface TestServer {
	base: string;
	requests: RecordedRequest[];
	readonly maxInFlight: number;
	readonly aborted: number;
	close(): Promise<void>;
}

/** 起一个本地服务，记录每个请求的方法、查询串、请求头与 body。 */
async function startServer(
	handler: (request: RecordedRequest, response: ServerResponse) => void | Promise<void>,
): Promise<TestServer> {
	const requests: RecordedRequest[] = [];
	const state = { inFlight: 0, maxInFlight: 0, aborted: 0 };
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", () => {
			const recorded: RecordedRequest = {
				method: request.method ?? "GET",
				url: new URL(request.url ?? "/", "http://127.0.0.1"),
				headers: request.headers,
				body,
			};
			requests.push(recorded);
			state.inFlight += 1;
			state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
			response.on("close", () => {
				state.inFlight -= 1;
				if (!response.writableEnded) state.aborted += 1;
			});
			void handler(recorded, response);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	return {
		base: `http://127.0.0.1:${address.port}`,
		requests,
		get maxInFlight() {
			return state.maxInFlight;
		},
		get aborted() {
			return state.aborted;
		},
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

function sendJson(
	response: ServerResponse,
	status: number,
	data: unknown,
	headers: Record<string, string> = {},
): void {
	response.writeHead(status, { "content-type": "application/json", ...headers });
	response.end(JSON.stringify(data));
}

function config(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}): LoadedConfig {
	return resolveConfig({ instances, ...extra } as ConfigFile, ENV);
}

function instance(base: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return { id: "i1", preset: "tavily", mode: "sdk", baseUrl: base, keys: ["${KEY_A}"], ...overrides };
}

function spec(instance: ResolvedInstance, overrides: Partial<RequestSpec> = {}): RequestSpec {
	return { instance, path: "/search", method: "POST", body: { query: "x" }, ...overrides };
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

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.fail("等待条件超时");
}

test("429 带 Retry-After 时换用另一把凭证，sdk 与 proxy 共用同一套池", async (t) => {
	for (const mode of ["sdk", "proxy"] as const) {
		let count = 0;
		const server = await startServer((request, response) => {
			count += 1;
			if (count === 1) {
				sendJson(response, 429, { detail: "rate limited" }, { "retry-after": "60" });
				return;
			}
			sendJson(response, 200, { request_id: "req-1" });
		});
		t.after(() => server.close());

		const client = new HttpClient(
			config([instance(server.base, { mode, keys: ["${KEY_A}", "${KEY_B}"] })]),
			{ env: ENV },
		);
		const response = await client.execute(["i1"], (target) => spec(target));

		assert.equal(response.instance, "i1", mode);
		assert.equal(server.requests.length, 2, mode);
		assert.equal(server.requests[0]?.headers.authorization, "Bearer key-a", mode);
		assert.equal(server.requests[1]?.headers.authorization, "Bearer key-b", mode);

		const [first, second] = client.poolState("i1");
		assert.equal(first?.cooling, true, mode);
		assert.equal(first?.reason, "RATE_LIMIT", mode);
		assert.ok((first?.cooldownSecondsLeft ?? 0) >= 59, mode);
		assert.equal(second?.cooling, false, mode);

		await client.execute(["i1"], (target) => spec(target));
		assert.equal(server.requests[2]?.headers.authorization, "Bearer key-b", mode);
	}
});

test("唯一凭证进入冷却后仍可回退使用，不抛 KeyPoolExhausted", async (t) => {
	let count = 0;
	const server = await startServer((request, response) => {
		count += 1;
		if (count === 1) {
			sendJson(response, 429, { request_id: "req-1" }, { "retry-after": "60" });
			return;
		}
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base)]), { env: ENV });
	const error = await rejection(client.execute(["i1"], (target) => spec(target)));
	assert.equal(error.code, "rateLimit");
	assert.equal(error.status, 429);
	assert.equal(error.retryAfter, 60);
	assert.equal(error.requestId, "req-1");

	const response = await client.execute(["i1"], (target) => spec(target));
	assert.equal(response.status, 200);
	assert.equal(server.requests.length, 2);
	assert.equal(server.requests[1]?.headers.authorization, "Bearer key-a");
});

test("状态码分类：401/403 是 auth，432/433 是 quota，429 是 rateLimit", async (t) => {
	const cases: [number, string][] = [
		[401, "auth"],
		[403, "auth"],
		[432, "quota"],
		[433, "quota"],
		[429, "rateLimit"],
		[500, "server"],
		[400, "invalidRequest"],
	];
	for (const [status, code] of cases) {
		const server = await startServer((request, response) => sendJson(response, status, { detail: "nope" }));
		const client = new HttpClient(config([instance(server.base)]), { env: ENV });
		const error = await rejection(client.execute(["i1"], (target) => spec(target)));
		assert.equal(error.code, code, `status ${status}`);
		assert.equal(error.status, status);
		await server.close();
	}
});

test("相同的错误体只在 Kimi 对应端点覆盖 HTTP 状态码分类", async (t) => {
	const blocked = { type: "security_risk", message: "blocked by provider policy" };
	const quota = { type: "exceeded_current_quota_error", message: "current quota exceeded" };
	const quotaByCode = { code: "exceeded_current_quota_error", message: "current quota exceeded" };
	const cases = [
		["deepseek", "fetch", undefined, 403, blocked, "auth"],
		["deepseek", "search", undefined, 429, quota, "rateLimit"],
		["deepseek", "fetch", undefined, 429, quotaByCode, "rateLimit"],
		["kimi", "search", "search", 403, blocked, "auth"],
		["kimi", "/v1/tools/fetch", "fetch", 403, blocked, "invalidRequest"],
		["kimi", "/v1/tools/search_pro", "search", 429, quota, "quota"],
		["kimi", "/other", undefined, 429, quota, "rateLimit"],
	] as const;

	for (const [preset, path, operation, status, detail, expected] of cases) {
		const server = await startServer((_request, response) => sendJson(
			response, status, { error: detail }, { "x-request-id": "req-classification" },
		));
		t.after(() => server.close());

		const client = new HttpClient(config([instance(server.base, { preset })]), { env: ENV });
		const error = await rejection(client.execute(["i1"], (target) => spec(target, { path, operation })));
		assert.equal(error.code, expected, `${preset} ${path} ${status}`);
		assert.equal(error.status, status);
		assert.equal(error.requestId, "req-classification");
		assert.ok(error.message.includes(detail.message));
		assert.doesNotMatch(error.message, /key-a/);
	}
});

test("成功请求清除凭证冷却", async (t) => {
	let count = 0;
	const server = await startServer((request, response) => {
		count += 1;
		if (count === 1) {
			sendJson(response, 403, { detail: "denied" });
			return;
		}
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base)]), { env: ENV });
	await rejection(client.execute(["i1"], (target) => spec(target)));
	assert.equal(client.poolState("i1")[0]?.reason, "AUTH");

	await client.execute(["i1"], (target) => spec(target));
	assert.equal(client.poolState("i1")[0]?.cooling, false);
	assert.equal(client.poolState("i1")[0]?.reason, undefined);
});

test("池内凭证全部尝试后抛 KeyPoolExhausted，错误信息含池大小", async (t) => {
	const server = await startServer((request, response) => sendJson(response, 401, { detail: "bad key" }));
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base, { keys: ["${KEY_A}", "${KEY_B}"] })]), { env: ENV });
	const error = await rejection(client.execute(["i1"], (target) => spec(target)));
	assert.match(error.message, /共 2 个/);
	assert.equal(server.requests.length, 2);
});

test("实例并发上限生效：并发 8 个请求、上限 4", async (t) => {
	const server = await startServer(async (request, response) => {
		await new Promise((resolve) => setTimeout(resolve, 40));
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base, { concurrency: 4 })]), { env: ENV });
	await Promise.all(Array.from({ length: 8 }, () => client.execute(["i1"], (target) => spec(target))));
	assert.equal(server.requests.length, 8);
	assert.equal(server.maxInFlight, 4);
});

test("AbortSignal 取消后请求立即结束，服务端看到连接关闭", async (t) => {
	const server = await startServer(() => {
		// 故意不结束响应，等客户端取消。
	});
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base)]), { env: ENV });
	const controller = new AbortController();
	const pending = client.execute(["i1"], (target) => spec(target), { signal: controller.signal });
	setTimeout(() => controller.abort(), 50);

	const error = await rejection(pending);
	assert.equal(error.code, "aborted");
	await waitFor(() => server.aborted === 1);
});

test("普通超时用 timeoutMs，crawl 用 crawlTimeoutMs；POST 超时不重试", async (t) => {
	const server = await startServer(async (request, response) => {
		await new Promise((resolve) => setTimeout(resolve, 250));
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const loaded = config([instance(server.base)], {
		limits: { timeoutMs: 100, crawlTimeoutMs: 2_000 },
		failover: { retrySameInstance: 2 },
	});
	const client = new HttpClient(loaded, { env: ENV });

	const error = await rejection(client.execute(["i1"], (target) => spec(target)));
	assert.equal(error.code, "timeout");
	assert.match(error.message, /100ms/);
	assert.equal(server.requests.length, 1);

	const response = await client.execute(["i1"], (target) => spec(target, { kind: "crawl" }));
	assert.equal(response.status, 200);
	assert.equal(server.requests.length, 2);
});

test("配置 retrySameInstance 时 5xx 在同实例内重试（含 POST 与实例级覆盖），带 Retry-After 不立即同键重试", async (t) => {
	let getFailed = false;
	let postCount = 0;
	const server = await startServer((request, response) => {
		if (request.url.pathname === "/retry-after") {
			sendJson(response, 503, { detail: "busy" }, { "retry-after": "30" });
			return;
		}
		if (request.method === "POST") {
			postCount += 1;
			if (postCount === 1) {
				sendJson(response, 500, { detail: "boom" });
				return;
			}
			sendJson(response, 200, { ok: true });
			return;
		}
		if (!getFailed) {
			getFailed = true;
			sendJson(response, 500, { detail: "boom" });
			return;
		}
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const client = new HttpClient(
		config([instance(server.base, { id: "i1", retrySameInstance: 1 })]),
		{ env: ENV },
	);
	const ok = await client.execute(["i1"], (target) => spec(target, { method: "GET", body: undefined }));
	assert.equal(ok.status, 200);
	assert.equal(server.requests.length, 2);

	const postOk = await client.execute(["i1"], (target) => spec(target));
	assert.equal(postOk.status, 200);
	assert.equal(server.requests.length, 4);

	const retryAfterErr = await rejection(
		client.execute(["i1"], (target) => spec(target, { path: "/retry-after" })),
	);
	assert.equal(retryAfterErr.code, "server");
	assert.equal(retryAfterErr.retryAfter, 30);
	// 收到 Retry-After 后不立刻重试同一把 key，而是直接记录冷却。
	assert.equal(server.requests.length, 5);
	assert.equal(client.poolState("i1")[0]?.cooling, true);
	assert.equal(client.poolState("i1")[0]?.reason, "RETRY_AFTER");
});

test("鉴权落点：bearer、header、query、body、none", async (t) => {
	const server = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(() => server.close());

	const cases: {
		name: string;
		preset: string;
		keys: string[];
		auth?: Record<string, string>;
		check: (request: RecordedRequest) => void;
	}[] = [
		{
			name: "bearer",
			preset: "tavily",
			keys: ["${KEY_A}"],
			check: (request) => assert.equal(request.headers.authorization, "Bearer key-a"),
		},
		{
			name: "anysearch bearer",
			preset: "anysearch",
			keys: ["${KEY_A}"],
			check: (request) => assert.equal(request.headers.authorization, "Bearer key-a"),
		},
		{
			name: "header",
			preset: "exa",
			keys: ["${KEY_A}"],
			check: (request) => {
				assert.equal(request.headers["x-api-key"], "key-a");
				assert.equal(request.headers.authorization, undefined);
			},
		},
		{
			name: "query",
			preset: "tavily",
			keys: ["${KEY_A}"],
			auth: { type: "query", name: "api_key" },
			check: (request) => {
				assert.equal(request.url.searchParams.get("api_key"), "key-a");
				assert.equal(request.headers.authorization, undefined);
			},
		},
		{
			name: "body",
			preset: "tavily",
			keys: ["${KEY_A}"],
			auth: { type: "body", name: "api_key" },
			check: (request) => {
				assert.equal((JSON.parse(request.body) as { api_key?: string }).api_key, "key-a");
				assert.equal(request.headers.authorization, undefined);
			},
		},
		{
			name: "none",
			preset: "anysearch",
			keys: [],
			check: (request) => {
				assert.equal(request.headers.authorization, undefined);
				assert.equal(request.url.searchParams.get("api_key"), null);
				assert.equal(request.body, JSON.stringify({ query: "x" }));
			},
		},
	];

	for (const item of cases) {
		const loaded = config([
			instance(server.base, { preset: item.preset, keys: item.keys, auth: item.auth }),
		]);
		const client = new HttpClient(loaded, { env: ENV });
		const response = await client.execute(["i1"], (target) => spec(target));
		assert.equal(response.status, 200, item.name);
		const observed = server.requests[server.requests.length - 1];
		assert.ok(observed, item.name);
		item.check(observed);
	}
});

test("请求头：默认 UA、覆盖顺序、空字符串覆盖为不带标识、只发约定头", async (t) => {
	const server = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(() => server.close());

	const pkg = JSON.parse(
		readFileSync(new URL("../node_modules/@earendil-works/pi-coding-agent/package.json", import.meta.url), "utf8"),
	) as { version: string };
	const expectedDefault = `pi/${pkg.version} (${process.platform}; node/${process.version}; ${process.arch})`;
	const allowed = new Set([
		"accept",
		"accept-encoding",
		"accept-language",
		"authorization",
		"connection",
		"content-length",
		"content-type",
		"host",
		// sec-fetch-mode 由 Node 的 fetch 实现自己加上，不是插件发的。
		"sec-fetch-mode",
		"user-agent",
	]);

	const run = async (loaded: LoadedConfig, env: NodeJS.ProcessEnv = ENV): Promise<RecordedRequest> => {
		const client = new HttpClient(loaded, { env });
		const response = await client.execute(["i1"], (target) => spec(target));
		assert.equal(response.status, 200);
		const observed = server.requests[server.requests.length - 1];
		assert.ok(observed);
		const unexpected = Object.keys(observed.headers).filter((name) => !allowed.has(name));
		assert.deepEqual(unexpected, []);
		assert.equal(observed.headers.accept, "application/json");
		assert.equal(observed.headers["content-type"], "application/json");
		return observed;
	};

	assert.equal((await run(config([instance(server.base)]))).headers["user-agent"], expectedDefault);
	assert.equal(
		(await run(config([instance(server.base, { userAgent: "instance-ua/1" })]))).headers["user-agent"],
		"instance-ua/1",
	);
	assert.equal(
		(await run(config([instance(server.base)], { userAgent: "global-ua/2" }))).headers["user-agent"],
		"global-ua/2",
	);
	assert.equal(
		(await run(config([instance(server.base)]), { ...ENV, PI_SEARCH_USER_AGENT: "env-ua/3" })).headers["user-agent"],
		"env-ua/3",
	);
	assert.equal(
		(await run(config([instance(server.base, { userAgent: "instance-ua/1" })]), { ...ENV, PI_SEARCH_USER_AGENT: "env-ua/3" }))
			.headers["user-agent"],
		"instance-ua/1",
	);
	// 契约：空字符串表示不带标识。fetch 无法省略 user-agent（会补 node），因此发空值覆盖。
	assert.equal((await run(config([instance(server.base, { userAgent: "" })]))).headers["user-agent"], "");

	const last = server.requests[server.requests.length - 1];
	assert.ok(last);
	const values = Object.entries(last.headers)
		.filter(([name]) => name !== "authorization")
		.map(([, value]) => String(value));
	assert.ok(values.every((value) => !value.includes("key-a")));
	assert.ok(!last.body.includes("key-a"));
});

test("on 里的错误类会换到链上下一个实例", async (t) => {
	const cases: [number, string][] = [
		[401, "auth"],
		[402, "quota"],
		[429, "rateLimit"],
		[500, "server"],
	];
	for (const [status, code] of cases) {
		const failing = await startServer((request, response) => sendJson(response, status, { detail: "fail" }));
		const healthy = await startServer((request, response) => sendJson(response, 200, { ok: true }));
		const client = new HttpClient(
			config([instance(failing.base, { id: "a" }), instance(healthy.base, { id: "b" })]),
			{ env: ENV },
		);
		const response = await client.execute(["a", "b"], (target) => spec(target));
		assert.equal(response.instance, "b", code);
		assert.equal(response.degraded, true, code);
		assert.equal(failing.requests.length, 1, code);
		assert.equal(healthy.requests.length, 1, code);
		await failing.close();
		await healthy.close();
	}
});

test("连接失败归为 network 并换下一个实例", async (t) => {
	const placeholder = await startServer(() => {});
	const deadBase = placeholder.base;
	const healthy = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	await placeholder.close();
	t.after(() => healthy.close());

	const client = new HttpClient(config([instance(deadBase, { id: "a" }), instance(healthy.base, { id: "b" })]), {
		env: ENV,
	});
	const response = await client.execute(["a", "b"], (target) => spec(target));
	assert.equal(response.instance, "b");
	assert.equal(response.degraded, true);
});

test("上游 4xx 默认换下一个实例；显式加入 stopOn 后立即返回", async (t) => {
	for (const status of [400, 404, 408, 422]) {
		const failing = await startServer((request, response) => sendJson(response, status, { detail: "bad request" }));
		const healthy = await startServer((request, response) => sendJson(response, 200, { ok: true }));
		const client = new HttpClient(config([instance(failing.base, { id: "a" }), instance(healthy.base, { id: "b" })]), {
			env: ENV,
		});
		const response = await client.execute(["a", "b"], (target) => spec(target));
		assert.equal(response.instance, "b", `status ${status}`);
		assert.equal(response.degraded, true, `status ${status}`);
		assert.equal(failing.requests.length, 1, `status ${status}`);
		assert.equal(healthy.requests.length, 1, `status ${status}`);
		await failing.close();
		await healthy.close();
	}

	const failing = await startServer((request, response) => sendJson(response, 400, { detail: "bad request" }));
	const healthy = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await failing.close();
		await healthy.close();
	});

	const stoppedClient = new HttpClient(
		config([instance(failing.base, { id: "a" }), instance(healthy.base, { id: "b" })], {
			failover: { stopOn: ["invalidRequest", "aborted"] },
		}),
		{ env: ENV },
	);
	const error = await rejection(stoppedClient.execute(["a", "b"], (target) => spec(target)));
	assert.equal(error.code, "invalidRequest");
	assert.equal(failing.requests.length, 1);
	assert.equal(healthy.requests.length, 0);
	assert.deepEqual(error.unattempted, [{ instance: "b", provider: "tavily" }]);
});

test("超时默认切换到下一个实例；显式加入 stopOn 后不再切换；支持实例级 timeoutMs", async (t) => {
	const slow = await startServer(async (request, response) => {
		await new Promise((resolve) => setTimeout(resolve, 250));
		sendJson(response, 200, { ok: true });
	});
	const healthy = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await slow.close();
		await healthy.close();
	});

	const defaultClient = new HttpClient(
		config([instance(slow.base, { id: "a" }), instance(healthy.base, { id: "b" })], {
			limits: { timeoutMs: 100 },
		}),
		{ env: ENV },
	);
	const switched = await defaultClient.execute(["a", "b"], (target) => spec(target));
	assert.equal(switched.instance, "b");
	assert.equal(switched.degraded, true);
	assert.equal(healthy.requests.length, 1);

	const stoppedClient = new HttpClient(
		config([instance(slow.base, { id: "a" }), instance(healthy.base, { id: "b" })], {
			limits: { timeoutMs: 100 },
			failover: { stopOn: ["timeout", "aborted"] },
		}),
		{ env: ENV },
	);
	const error = await rejection(stoppedClient.execute(["a", "b"], (target) => spec(target)));
	assert.equal(error.code, "timeout");
	assert.equal(healthy.requests.length, 1);

	const perInstanceTimeout = new HttpClient(
		config([instance(slow.base, { id: "a", timeoutMs: 1_000 })], { limits: { timeoutMs: 80 } }),
		{ env: ENV },
	);
	const ok = await perInstanceTimeout.execute(["a"], (target) => spec(target));
	assert.equal(ok.status, 200);
});

test("全部凭证进入冷却后暂时跳过该供应商且不计入 maxAttempts；支持全局或实例关闭冷却", async (t) => {
	let now = 1_000_000;
	const a = await startServer((_request, response) =>
		sendJson(response, 503, { detail: "retry later" }, { "retry-after": "120" }),
	);
	const b = await startServer((_request, response) => sendJson(response, 500, { detail: "b down" }));
	const c = await startServer((_request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await a.close();
		await b.close();
		await c.close();
	});

	// 第 1 次：a 收到 Retry-After 冷却，b 返回 500，maxAttempts=2 截断未试 c。
	const client = new HttpClient(
		config(
			[
				instance(a.base, { id: "a" }),
				instance(b.base, { id: "b" }),
				instance(c.base, { id: "c" }),
			],
			{ failover: { maxAttempts: 2 } },
		),
		{ env: ENV, clock: () => now },
	);
	await rejection(client.execute(["a", "b", "c"], (target) => spec(target)));
	assert.equal(a.requests.length, 1);
	assert.equal(b.requests.length, 1);
	assert.equal(c.requests.length, 0);
	assert.equal(client.cooldownSecondsLeft("a"), 120);

	// 第 2 次：a 仍在冷却期，被跳过且不计入 maxAttempts=2，因此 b + c 都被尝试并由 c 成功返回。
	now += 10_000;
	const second = await client.execute(["a", "b", "c"], (target) => spec(target));
	assert.equal(second.instance, "c");
	assert.equal(second.degraded, true);
	assert.equal(a.requests.length, 1, "冷却中的 a 不应再次发起请求");
	assert.equal(b.requests.length, 2);
	assert.equal(c.requests.length, 1);
	assert.ok(second.skipped?.some((line) => /已跳过 a：冷却中（剩余 110s）/.test(line)));

	// 冷却到期后 a 恢复参与尝试。
	now += 120_000;
	await client.execute(["a", "c"], (target) => spec(target));
	assert.equal(a.requests.length, 2);

	// 全局或实例设置 cooldownSeconds: 0 时不冷却，也不跳过。
	const noCooldown = new HttpClient(
		config([instance(a.base, { id: "a" }), instance(c.base, { id: "c" })], {
			failover: { cooldownSeconds: 0 },
		}),
		{ env: ENV, clock: () => now },
	);
	await noCooldown.execute(["a", "c"], (target) => spec(target));
	await noCooldown.execute(["a", "c"], (target) => spec(target));
	assert.equal(a.requests.length, 4);
	assert.equal(noCooldown.cooldownSecondsLeft("a"), 0);
});

test("本地配额拦截跳过不计入 maxAttempts", async (t) => {
	const a = await startServer((_request, response) => sendJson(response, 200, { ok: true }));
	const b = await startServer((_request, response) => sendJson(response, 500, { detail: "b down" }));
	const c = await startServer((_request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await a.close();
		await b.close();
		await c.close();
	});

	const loaded = config(
		[
			instance(a.base, { id: "a", keyQuota: { limit: 1, period: "month" } }),
			instance(b.base, { id: "b" }),
			instance(c.base, { id: "c" }),
		],
		{ failover: { maxAttempts: 2 } },
	);
	const client = new HttpClient(loaded, { env: ENV });
	// 耗尽 a 的本地 1 次配额。
	const first = await client.execute(["a", "b", "c"], (target) => spec(target));
	assert.equal(first.instance, "a");

	// 第 2 次：a 本地配额已满（未发请求）不占用 maxAttempts=2，因此 b(1) + c(2) 均可尝试并由 c 成功。
	const second = await client.execute(["a", "b", "c"], (target) => spec(target));
	assert.equal(second.instance, "c");
	assert.equal(second.degraded, true);
	assert.equal(a.requests.length, 1);
	assert.equal(b.requests.length, 1);
	assert.equal(c.requests.length, 1);
});

test("HTTP 200 业务失败与空正文不在同实例重试，直接切下一个实例", async (t) => {
	const bizFail = await startServer((_request, response) => sendJson(response, 200, { code: -1 }));
	const healthy = await startServer((_request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await bizFail.close();
		await healthy.close();
	});

	for (const code of ["server", "network"] as const) {
		const beforeFail = bizFail.requests.length;
		const beforeOk = healthy.requests.length;
		const client = new HttpClient(
			config([instance(bizFail.base, { id: "a", retrySameInstance: 2 }), instance(healthy.base, { id: "b" })]),
			{ env: ENV },
		);
		const response = await client.execute(
			["a", "b"],
			(target) => spec(target),
			{},
			(res) => {
				if (res.instance === "a") {
					throw new ProviderError({ instance: "a", code, status: 200, message: "business failure" });
				}
			},
		);
		assert.equal(response.instance, "b", code);
		assert.equal(bizFail.requests.length - beforeFail, 1, `HTTP 200 ${code} 业务失败不应同键重试`);
		assert.equal(healthy.requests.length - beforeOk, 1, code);
	}
});

test("未发请求的本地配额拦截与 OAuth 取令牌失败不触发实例冷却", async (t) => {
	let now = 1_000_000;
	const a = await startServer((_request, response) => sendJson(response, 200, { ok: true }));
	const b = await startServer((_request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await a.close();
		await b.close();
	});

	// 1. pool 模式无 KeyPool：本地配额用满拦截后不应进入冷却，清零后立即恢复调用。
	const usage = new UsageStore({ clock: () => now });
	const poolLoaded = config([
		instance(a.base, { id: "pool-a", mode: "pool", keyQuota: { limit: 1, period: "month" } }),
		instance(b.base, { id: "b" }),
	]);
	const poolClient = new HttpClient(poolLoaded, { env: ENV, usage, clock: () => now });
	assert.equal((await poolClient.execute(["pool-a", "b"], (target) => spec(target))).instance, "pool-a");
	assert.equal((await poolClient.execute(["pool-a", "b"], (target) => spec(target))).instance, "b");
	assert.equal(poolClient.cooldownSecondsLeft("pool-a"), 0);
	usage.setUsage("tavily", "key-a", { limit: 1, period: "month" }, 0);
	assert.equal((await poolClient.execute(["pool-a", "b"], (target) => spec(target))).instance, "pool-a");

	// 2. Cloudflare OAuth 取令牌失败（未发上游请求）不应进入冷却，恢复后立即调用。
	let failOAuth = true;
	const cfLoaded = resolveConfig(
		{
			instances: [
				{ id: "cf", preset: "cloudflare", mode: "sdk", baseUrl: a.base, keys: [], accountId: "acct-1" },
				instance(b.base, { id: "b" }),
			],
		},
		ENV,
		{ cloudflareOAuthTokens: { cf: { accountId: "acct-1" } } },
	);
	const cfClient = new HttpClient(cfLoaded, {
		env: ENV,
		clock: () => now,
		cloudflareOAuth: {
			async accessToken() {
				if (failOAuth) throw new Error("temporary refresh failure");
				return "cf-live-token";
			},
		},
	});
	assert.equal((await cfClient.execute(["cf", "b"], (target) => spec(target))).instance, "b");
	assert.equal(cfClient.cooldownSecondsLeft("cf"), 0);
	failOAuth = false;
	assert.equal((await cfClient.execute(["cf", "b"], (target) => spec(target))).instance, "cf");
});

test("maxAttempts 大于就绪候选数时每个候选只尝试一次", async (t) => {
	const server = await startServer((_request, response) => sendJson(response, 503, { detail: "down" }));
	t.after(() => server.close());
	const loaded = config([
		instance(server.base, { id: "a" }), instance(server.base, { id: "off", enabled: false }),
		instance(server.base, { id: "missing", keys: ["${UNSET_KEY}"] }), instance(server.base, { id: "b" }),
	], { failover: { maxAttempts: 8 } });
	const client = new HttpClient(loaded, { env: ENV });
	assert.deepEqual(loaded.searchChain, ["a", "b"]);
	const error = await rejection(client.execute(loaded.searchChain, (target) => spec(target)));
	assert.deepEqual(error.attempts.map(({ instance }) => instance), ["a", "b"]);
	assert.deepEqual(error.unattempted, []);
	assert.equal(server.requests.length, 2);
});

test("maxAttempts 限制链上尝试的实例数，错误里列出未尝试的实例", async (t) => {
	const a = await startServer((request, response) => sendJson(response, 401, { detail: "a" }));
	const b = await startServer((request, response) => sendJson(response, 401, { detail: "b" }));
	const c = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await a.close();
		await b.close();
		await c.close();
	});

	const client = new HttpClient(
		config([instance(a.base, { id: "a" }), instance(b.base, { id: "b" }), instance(c.base, { id: "c" })], {
			failover: { maxAttempts: 2 },
		}),
		{ env: ENV },
	);
	const error = await rejection(client.execute(["a", "b", "c"], (target) => spec(target)));
	assert.equal(error.code, "auth");
	assert.equal(error.instance, "b");
	assert.equal(a.requests.length, 1);
	assert.equal(b.requests.length, 1);
	assert.equal(c.requests.length, 0);
	assert.deepEqual(error.unattempted, [{ instance: "c", provider: "tavily" }]);
	assert.deepEqual(
		error.attempts.map((attempt) => `${attempt.instance}:${attempt.provider}:${attempt.code}`),
		["a:tavily:auth", "b:tavily:auth"],
	);
	assert.match(error.message, /未尝试：c/);
});

test("failover.enabled 为 false 时只打第一个实例并列出未尝试的实例", async (t) => {
	const a = await startServer((request, response) => sendJson(response, 401, { detail: "a" }));
	const b = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await a.close();
		await b.close();
	});

	const client = new HttpClient(
		config([instance(a.base, { id: "a" }), instance(b.base, { id: "b" })], { failover: { enabled: false } }),
		{ env: ENV },
	);
	const error = await rejection(client.execute(["a", "b"], (target) => spec(target)));
	assert.equal(error.code, "auth");
	assert.deepEqual(error.unattempted, [{ instance: "b", provider: "tavily" }]);
	assert.equal(b.requests.length, 0);
	assert.match(error.message, /未尝试：b/);
});

test("实例级 failover 为 false 时失败即终止", async (t) => {
	const a = await startServer((request, response) => sendJson(response, 500, { detail: "a" }));
	const b = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await a.close();
		await b.close();
	});

	const client = new HttpClient(
		config([instance(a.base, { id: "a", failover: false }), instance(b.base, { id: "b" })]),
		{ env: ENV },
	);
	const error = await rejection(client.execute(["a", "b"], (target) => spec(target)));
	assert.equal(error.code, "server");
	assert.equal(b.requests.length, 0);
	assert.deepEqual(error.unattempted, [{ instance: "b", provider: "tavily" }]);
});

test("单实例失败时仍保留带供应商的 attempts", async (t) => {
	const server = await startServer((request, response) =>
		sendJson(response, 400, { detail: "bad request" }, { "x-request-id": "req-400" }),
	);
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base, { id: "only" })]), { env: ENV });
	const error = await rejection(client.execute(["only"], (target) => spec(target)));

	assert.equal(error.code, "invalidRequest");
	assert.equal(error.status, 400);
	assert.equal(error.requestId, "req-400");
	assert.deepEqual(error.unattempted, []);
	assert.deepEqual(error.attempts, [
		{ instance: "only", stage: "request", provider: "tavily", code: "invalidRequest", status: 400, message: "HTTP 400: bad request" },
	]);
	assert.equal(server.requests.length, 1);
});

test("全部实例失败时 attempts 按尝试顺序保留各自的供应商", async (t) => {
	const first = await startServer((request, response) => sendJson(response, 500, { detail: "boom" }));
	const second = await startServer((request, response) => sendJson(response, 502, { detail: "bad gateway" }));
	t.after(async () => {
		await first.close();
		await second.close();
	});

	const client = new HttpClient(
		config([
			instance(first.base, { id: "a" }),
			{ id: "b", preset: "anysearch", mode: "sdk", baseUrl: second.base, keys: [] },
		]),
		{ env: ENV },
	);
	const error = await rejection(client.execute(["a", "b"], (target) => spec(target)));

	assert.deepEqual(
		error.attempts.map((attempt) => `${attempt.instance}:${attempt.provider}:${attempt.code}:${attempt.status}`),
		["a:tavily:server:500", "b:anysearch:server:502"],
	);
	assert.deepEqual(error.unattempted, []);
	assert.match(error.message, /实例全部失败/);
	// 尝试链只留下定位信息与错误摘要，凭证不进入错误输出。
	assert.doesNotMatch(JSON.stringify(error.attempts), /key-a/);
});

test("pool 模式只在插件侧用一个凭证，不建池", async (t) => {
	let count = 0;
	const server = await startServer((request, response) => {
		count += 1;
		if (count === 1) {
			sendJson(response, 429, { detail: "limited" }, { "retry-after": "30" });
			return;
		}
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const loaded = config([instance(server.base, { mode: "pool", keys: ["${KEY_A}", "${KEY_B}"] })]);
	assert.ok(loaded.warnings.some((warning) => /pool 模式只用一个凭证/.test(warning)));

	const client = new HttpClient(loaded, { env: ENV });
	const error = await rejection(client.execute(["i1"], (target) => spec(target)));
	assert.equal(error.code, "rateLimit");
	assert.deepEqual(client.poolState("i1"), []);

	const response = await client.execute(["i1"], (target) => spec(target));
	assert.equal(response.status, 200);
	assert.equal(server.requests.length, 2);
	assert.equal(server.requests[1]?.headers.authorization, "Bearer key-a");
});

test("requestId 从响应体与响应头按顺序取", async (t) => {
	const bodyServer = await startServer((request, response) => sendJson(response, 200, { request_id: "req-body" }));
	const headerServer = await startServer((request, response) =>
		sendJson(response, 200, { ok: true }, { "cf-ray": "ray-1" }),
	);
	t.after(async () => {
		await bodyServer.close();
		await headerServer.close();
	});

	const bodyResponse = await new HttpClient(config([instance(bodyServer.base)]), { env: ENV }).execute(
		["i1"],
		(target) => spec(target),
	);
	assert.equal(bodyResponse.requestId, "req-body");

	const headerResponse = await new HttpClient(config([instance(headerServer.base)]), { env: ENV }).execute(
		["i1"],
		(target) => spec(target),
	);
	assert.equal(headerResponse.requestId, "ray-1");
});

test("状态码分类与 Retry-After 解析", () => {
	assert.equal(classifyStatus(401), "auth");
	assert.equal(classifyStatus(403), "auth");
	assert.equal(classifyStatus(402), "quota");
	assert.equal(classifyStatus(432), "quota");
	assert.equal(classifyStatus(433), "quota");
	assert.equal(classifyStatus(408), "timeout");
	assert.equal(classifyStatus(429), "rateLimit");
	assert.equal(classifyStatus(503), "server");
	assert.equal(classifyStatus(404), "invalidRequest");

	assert.equal(parseRetryAfter("120"), 120);
	assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:30 GMT")), 30);
	assert.equal(parseRetryAfter("bogus"), undefined);
	assert.equal(parseRetryAfter(null), undefined);
});

test("并发满时排队请求取消后立即结束，不发上游请求", async (t) => {
	const server = await startServer(async (request, response) => {
		await new Promise((resolve) => setTimeout(resolve, 120));
		sendJson(response, 200, { ok: true });
	});
	t.after(() => server.close());

	const client = new HttpClient(config([instance(server.base, { concurrency: 1 })]), { env: ENV });
	const first = client.execute(["i1"], (target) => spec(target));
	await waitFor(() => server.requests.length === 1);

	const controller = new AbortController();
	const queued = client.execute(["i1"], (target) => spec(target), { signal: controller.signal });
	await new Promise((resolve) => setImmediate(resolve));

	const startedAt = Date.now();
	controller.abort();
	const error = await rejection(queued);
	assert.equal(error.code, "aborted");
	assert.ok(Date.now() - startedAt < 100, "排队请求应立即结束");
	await first;

	assert.equal(server.requests.length, 1);
	// 名额已归还：第三个请求不再排队。
	const third = await client.execute(["i1"], (target) => spec(target));
	assert.equal(third.status, 200);
});

test("首个实例失败后、下一个实例开始前取消，结果为 aborted", async (t) => {
	const failing = await startServer((request, response) => sendJson(response, 401, { detail: "bad key" }));
	const healthy = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(async () => {
		await failing.close();
		await healthy.close();
	});

	const controller = new AbortController();
	const client = new HttpClient(config([instance(failing.base, { id: "a" }), instance(healthy.base, { id: "b" })]), {
		env: ENV,
	});

	const error = await rejection(
		client.execute(
			["a", "b"],
			(target) => {
				// a 已经以 401 失败；轮到 b 时取消，取消点固定在下一个实例发出请求之前。
				if (target.id === "b") controller.abort();
				return spec(target);
			},
			{ signal: controller.signal },
		),
	);
	assert.equal(error.code, "aborted");
	assert.equal(error.instance, "b");
	assert.deepEqual(
		error.attempts.map((attempt) => `${attempt.instance}:${attempt.provider}:${attempt.code}`),
		["a:tavily:auth"],
	);
	assert.equal(failing.requests.length, 1);
	assert.equal(healthy.requests.length, 0);
});

test("execute 直接传入停用或未配置的实例 id 时不发请求", async (t) => {
	const server = await startServer((request, response) => sendJson(response, 200, { ok: true }));
	t.after(() => server.close());

	const client = new HttpClient(
		config([
			instance(server.base, { id: "off", enabled: false }),
			instance(server.base, { id: "unconfigured", keys: [] }),
			instance(server.base, { id: "ready" }),
		]),
		{ env: ENV },
	);

	const error = await rejection(client.execute(["off", "unconfigured"], (target) => spec(target)));
	assert.equal(error.code, "invalidRequest");
	assert.match(error.message, /没有可调用的实例/);
	assert.match(error.message, /off/);
	assert.match(error.message, /unconfigured/);
	assert.equal(server.requests.length, 0);

	// 同一条链里混入可调用实例时，只打可调用的那个。
	const response = await client.execute(["off", "ready"], (target) => spec(target));
	assert.equal(response.instance, "ready");
	assert.equal(server.requests.length, 1);
});

test("cloudflare sdk 实例未填静态 key 时从 cloudflareOAuth 按实例取 Bearer 令牌", async (t) => {
	const server = await startServer((_request, response) => sendJson(response, 200, { success: true, result: "ok" }));
	t.after(() => server.close());

	const loaded = resolveConfig(
		{ instances: [{ id: "cf", preset: "cloudflare", mode: "sdk", baseUrl: server.base, keys: [] }] },
		{},
		{ cloudflareOAuthTokens: { cf: { accountId: "acct-77" } } },
	);
	const client = new HttpClient(loaded, {
		env: {},
		cloudflareOAuth: { accessToken: async (instanceId) => `cf-oauth-${instanceId}` },
	});

	const response = await client.execute(["cf"], (target) => ({
		instance: target,
		path: "markdown",
		method: "POST",
		body: { url: "https://example.com" },
	}));

	assert.equal(response.status, 200);
	assert.equal(server.requests.length, 1);
	assert.equal(server.requests[0]?.headers.authorization, "Bearer cf-oauth-cf");
	assert.equal(server.requests[0]?.url.pathname, "/v4/accounts/acct-77/browser-rendering/markdown");
});

test("多 Cloudflare OAuth 实例分别携带各自令牌与 accountId，首个限流后自动切换到下一个", async (t) => {
	const server = await startServer((request, response) => {
		if (request.url.pathname.includes("/acct-a/")) {
			sendJson(response, 429, { success: false, errors: [{ code: 429, message: "rate limited" }] });
			return;
		}
		sendJson(response, 200, { success: true, result: "ok-b" });
	});
	t.after(() => server.close());

	const loaded = resolveConfig(
		{
			instances: [
				{ id: "cf-a", preset: "cloudflare", mode: "sdk", baseUrl: server.base, keys: [] },
				{ id: "cf-b", preset: "cloudflare", mode: "sdk", baseUrl: server.base, keys: [] },
			],
		},
		{},
		{
			cloudflareOAuthTokens: {
				"cf-a": { accountId: "acct-a" },
				"cf-b": { accountId: "acct-b" },
			},
		},
	);
	const tokens: Record<string, string> = { "cf-a": "token-a", "cf-b": "token-b" };
	const client = new HttpClient(loaded, {
		env: {},
		cloudflareOAuth: {
			accessToken: async (instanceId) => tokens[instanceId] ?? "",
		},
	});

	const response = await client.execute(["cf-a", "cf-b"], (target) => ({
		instance: target,
		path: "markdown",
		method: "POST",
		body: { url: "https://example.com" },
	}));

	assert.equal(response.instance, "cf-b");
	assert.equal(response.degraded, true);
	assert.equal(server.requests.length, 2);
	assert.equal(server.requests[0]?.url.pathname, "/v4/accounts/acct-a/browser-rendering/markdown");
	assert.equal(server.requests[0]?.headers.authorization, "Bearer token-a");
	assert.equal(server.requests[1]?.url.pathname, "/v4/accounts/acct-b/browser-rendering/markdown");
	assert.equal(server.requests[1]?.headers.authorization, "Bearer token-b");
});

test("加载后静态 key 变量失效时不调用 OAuth，变量恢复后仍使用静态凭据", async (t) => {
	const server = await startServer((_request, response) => sendJson(response, 200, { success: true, result: "ok" }));
	t.after(() => server.close());
	const env: NodeJS.ProcessEnv = { STATIC_KEY: "initial-static" };
	const instance = { id: "static", preset: "cloudflare", baseUrl: server.base, keys: ["${STATIC_KEY}"], accountId: "acct-static" };
	const loaded = resolveConfig({ instances: [instance] }, env, { cloudflareOAuthTokens: { static: { accountId: "acct-oauth" } } });
	let oauthCalls = 0;
	const client = new HttpClient(loaded, {
		env,
		cloudflareOAuth: { async accessToken() { oauthCalls++; return "local-oauth"; } },
	});
	const request = () => client.execute(["static"], (target) => spec(target, { path: "markdown" }));
	await request();
	delete env.STATIC_KEY;
	const error = await rejection(request());
	assert.match(error.message, /凭证未解析/);
	assert.equal(error.attempts[0]?.stage, "prepare");
	assert.equal(server.requests.length, 1);
	env.STATIC_KEY = "restored-static";
	await request();
	assert.deepEqual(server.requests.map((req) => req.headers.authorization), ["Bearer initial-static", "Bearer restored-static"]);
	assert.equal(oauthCalls, 0);
});
