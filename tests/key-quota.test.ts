import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveConfig } from "../src/config.ts";
import { HttpClient, ProviderError } from "../src/http.ts";
import {
	calendarWindow,
	formatQuotaPeriod,
	keyFingerprint,
	parseQuotaPeriod,
	UsageStore,
} from "../src/key-quota.ts";
import { SearchService } from "../src/search-service.ts";
import { barrier, sendJson, startMockServer } from "./mock-server.ts";

const TENCENT_OK = {
	Response: {
		Query: "测试",
		RequestId: "req-ok",
		Pages: [JSON.stringify({ title: "结果", url: "https://example.com/1", passage: "摘要" })],
	},
};

const ANYSEARCH_OK = {
	code: 0,
	data: { results: [{ title: "兜底结果", url: "https://fallback.example.com/1", snippet: "来自 anysearch" }] },
};

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
	try {
		await promise;
		assert.fail("预期抛 ProviderError");
	} catch (error) {
		assert.ok(error instanceof ProviderError, `实际错误类型：${String(error)}`);
		return error;
	}
}

test("周期解析支持自然周期与固定时长，拒绝非法格式", () => {
	assert.deepEqual(parseQuotaPeriod("month"), { kind: "calendar", unit: "month", canonical: "month" });
	assert.deepEqual(parseQuotaPeriod(" DAY "), { kind: "calendar", unit: "day", canonical: "day" });
	assert.deepEqual(parseQuotaPeriod("week"), { kind: "calendar", unit: "week", canonical: "week" });
	assert.deepEqual(parseQuotaPeriod("year"), { kind: "calendar", unit: "year", canonical: "year" });

	const d30 = parseQuotaPeriod(" 30D ");
	assert.equal(d30?.kind, "duration");
	assert.equal(d30?.canonical, "30d");
	assert.equal(d30?.kind === "duration" ? d30.durationMs : 0, 30 * 24 * 60 * 60 * 1000);

	assert.equal(parseQuotaPeriod("12h")?.canonical, "12h");
	assert.equal(parseQuotaPeriod("2w")?.canonical, "2w");
	assert.equal(formatQuotaPeriod("month"), "自然月");
	assert.equal(formatQuotaPeriod("7d"), "7天");
	assert.equal(formatQuotaPeriod("24h"), "24小时");

	for (const bad of ["", "0d", "-7d", "2m", "1mo", "daily", "5000d", "1.5d"]) {
		assert.equal(parseQuotaPeriod(bad), undefined, `应拒绝 ${bad}`);
	}
});

test("自然月、自然周、自然日与自然年跨周期自动轮转清零", () => {
	let now = new Date(2026, 11, 31, 23, 59, 0, 0).getTime();
	const store = new UsageStore({ clock: () => now });
	const monthly = { limit: 2, period: "month" };

	const r1 = store.tryReserve("tencent", "sk-key-a", monthly);
	const r2 = store.tryReserve("tencent", "sk-key-a", monthly);
	assert.ok(r1 && r2);
	r1.commit();
	r2.commit();
	assert.equal(store.tryReserve("tencent", "sk-key-a", monthly), undefined);
	assert.equal(store.snapshotOne("tencent", "sk-key-a", monthly).exhausted, true);

	// 跨入 2027-01-01 00:00 后自然月自动重置。
	now = new Date(2027, 0, 1, 0, 0, 0, 0).getTime();
	const next = store.snapshotOne("tencent", "sk-key-a", monthly);
	assert.equal(next.used, 0);
	assert.equal(next.remaining, 2);
	assert.equal(next.exhausted, false);

	const r3 = store.tryReserve("tencent", "sk-key-a", monthly);
	assert.ok(r3);
	r3.commit();
	assert.equal(store.snapshotOne("tencent", "sk-key-a", monthly).used, 1);

	// 自然周以周一 00:00 切分：2026-12-06（周日）与 2026-12-07（周一）分属不同周。
	const sun = calendarWindow("week", new Date(2026, 11, 6, 23, 0, 0, 0).getTime());
	const mon = calendarWindow("week", new Date(2026, 11, 7, 0, 0, 0, 0).getTime());
	assert.notEqual(sun.windowKey, mon.windowKey);
	assert.equal(sun.windowEnd, mon.windowStart);
});

test("自定义固定周期从首次计费起算，到期后自动轮转", () => {
	let now = new Date(2026, 11, 3, 10, 0, 0, 0).getTime();
	const store = new UsageStore({ clock: () => now });
	const quota = { limit: 1, period: "7d" };

	// 尚未发生调用时窗口未启动。
	assert.equal(store.snapshotOne("tencent", "sk-custom", quota).windowEnd, undefined);

	const r1 = store.tryReserve("tencent", "sk-custom", quota);
	assert.ok(r1);
	r1.commit();
	assert.equal(store.tryReserve("tencent", "sk-custom", quota), undefined);

	// 6 天 23 小时后仍在同一周期，继续拦截。
	now += 7 * 24 * 60 * 60 * 1000 - 1;
	assert.equal(store.tryReserve("tencent", "sk-custom", quota), undefined);

	// 满 7 天整后轮转清零。
	now += 1;
	assert.equal(store.snapshotOne("tencent", "sk-custom", quota).used, 0);
	const r2 = store.tryReserve("tencent", "sk-custom", quota);
	assert.ok(r2);
	r2.commit();
	assert.equal(store.snapshotOne("tencent", "sk-custom", quota).used, 1);
});

test("修改 limit 保留当前周期计数，切换周期后重新起算", () => {
	const now = new Date(2026, 11, 3, 10, 0, 0, 0).getTime();
	const store = new UsageStore({ clock: () => now });
	store.setUsage("tencent", "sk-k1", { limit: 2000, period: "month" }, 50);

	// 仅调低 limit 到 40，原 50 次计数保留并立即触发拦截。
	const tightened = store.snapshotOne("tencent", "sk-k1", { limit: 40, period: "month" });
	assert.equal(tightened.used, 50);
	assert.equal(tightened.exhausted, true);
	assert.equal(store.tryReserve("tencent", "sk-k1", { limit: 40, period: "month" }), undefined);

	// 切换周期为 7d 后按新周期重新计数。
	const switched = store.snapshotOne("tencent", "sk-k1", { limit: 40, period: "7d" });
	assert.equal(switched.used, 0);
	assert.equal(switched.exhausted, false);
});

test("用量文件 0600 权限落盘、仅存 SHA-256 指纹、多个存储实例共享计数、损坏文件直接报错", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-usage-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const usagePath = join(dir, "search-usage.json");
	const secret = "sk-tencent-secret-value-9999";
	const quota = { limit: 2000, period: "month" };
	const now = new Date(2026, 11, 3, 12, 0, 0, 0).getTime();

	const storeA = new UsageStore({ filePath: usagePath, clock: () => now });
	const storeB = new UsageStore({ filePath: usagePath, clock: () => now });

	const rA = storeA.tryReserve("tencent", secret, quota);
	const rB = storeB.tryReserve("tencent", secret, quota);
	assert.ok(rA && rB);
	rA.commit();
	rB.commit();

	// 权限 0600 且不包含密钥明文，只包含哈希指纹。
	assert.equal(statSync(usagePath).mode & 0o777, 0o600);
	const raw = readFileSync(usagePath, "utf8");
	assert.doesNotMatch(raw, /secret-value-9999/);
	assert.ok(raw.includes(keyFingerprint("tencent", secret)));

	// 新开实例重启读取到完整累加值 2。
	const storeC = new UsageStore({ filePath: usagePath, clock: () => now });
	assert.equal(storeC.snapshotOne("tencent", secret, quota).used, 2);

	// 文件损坏时拒绝静默清零，报错包含文件路径。
	writeFileSync(usagePath, "{ broken json");
	const storeBroken = new UsageStore({ filePath: usagePath, clock: () => now });
	assert.throws(
		() => storeBroken.tryReserve("tencent", secret, quota),
		(error: Error) => error.message.includes(usagePath),
	);
});

test("多密钥单 key 达限后自动换下一把 key，全部达限后零请求硬拦截并切链兜底", async (t) => {
	const tencentServer = await startMockServer((_request, response) => sendJson(response, 200, TENCENT_OK));
	const anysearchServer = await startMockServer((_request, response) => sendJson(response, 200, ANYSEARCH_OK));
	t.after(() => tencentServer.close());
	t.after(() => anysearchServer.close());

	let now = new Date(2026, 11, 3, 15, 0, 0, 0).getTime();
	const usage = new UsageStore({ clock: () => now });
	const loaded = resolveConfig({
		instances: [
			{
				id: "tc",
				preset: "tencent",
				mode: "sdk",
				baseUrl: tencentServer.base,
				keys: ["sk-key-one", "sk-key-two"],
				keyQuota: { limit: 2, period: "month" },
			},
			{
				id: "any",
				preset: "anysearch",
				mode: "sdk",
				baseUrl: anysearchServer.base,
				keys: [],
				priority: 999,
			},
		],
	});
	const service = new SearchService(loaded, new HttpClient(loaded, { usage, clock: () => now }));

	// 2 把 key 各 2 次，共 4 次均由 tencent 完成且各用 2 次。
	for (let i = 0; i < 4; i += 1) {
		const res = await service.search({ query: `第${i + 1}次` });
		assert.equal(res.instance, "tc");
		assert.equal(res.degraded, false);
	}
	assert.equal(tencentServer.requests.length, 4);
	const authHeaders = tencentServer.requests.map((r) => r.headers.authorization);
	assert.equal(authHeaders.filter((h) => h === "Bearer sk-key-one").length, 2);
	assert.equal(authHeaders.filter((h) => h === "Bearer sk-key-two").length, 2);

	// 第 5 次：tencent 两把 key 都已满，不发任何请求给 tencent，直接换链到 anysearch 兜底。
	const degraded = await service.search({ query: "第5次" });
	assert.equal(degraded.instance, "any");
	assert.equal(degraded.degraded, true);
	assert.equal(tencentServer.requests.length, 4);
	assert.equal(anysearchServer.requests.length, 1);

	// 显式指定 tc 时直接报 quota 错误并给出重置时间，仍然零请求发往 tencent。
	const blocked = await rejection(service.search({ query: "显式测试", instance: "tc" }));
	assert.equal(blocked.code, "quota");
	assert.match(blocked.message, /本地调用限额/);
	assert.match(blocked.message, /2027-01-01 00:00/);
	assert.equal(tencentServer.requests.length, 4);

	// 跨月后自动恢复调用。
	now = new Date(2027, 0, 1, 0, 0, 0, 0).getTime();
	const afterReset = await service.search({ query: "次月首次", instance: "tc" });
	assert.equal(afterReset.instance, "tc");
	assert.equal(tencentServer.requests.length, 5);
});

test("并发请求受预占硬拦截不超发；业务失败与 HTTP 失败不扣额度，超时保守扣额度", async (t) => {
	let mode: "slow-ok" | "biz-error" | "http-429" | "timeout" = "slow-ok";
	const admitted = barrier();
	const respond = barrier();
	const server = await startMockServer(async (request, response) => {
		if (mode === "biz-error") {
			if (request.headers.authorization === "Bearer sk-bad") {
				sendJson(response, 200, {
					Response: { Error: { Code: "RequestLimitExceeded", Message: "QPS 超限" }, RequestId: "req-rl" },
				});
				return;
			}
			sendJson(response, 200, TENCENT_OK);
			return;
		}
		if (mode === "http-429") {
			sendJson(response, 429, { error: "too many requests" });
			return;
		}
		if (mode === "timeout") {
			// 专门的超时场景不返回响应，由客户端的超时信号结束。
			return;
		}
		if (server.requests.length === 2) admitted.open();
		await respond.wait;
		sendJson(response, 200, TENCENT_OK);
	});
	t.after(() => server.close());

	const now = new Date(2026, 11, 3, 16, 0, 0, 0).getTime();
	const usage = new UsageStore({ clock: () => now });
	const loaded = resolveConfig({
		instances: [
			{
				id: "tc",
				preset: "tencent",
				mode: "sdk",
				baseUrl: server.base,
				keys: ["sk-only"],
				concurrency: 8,
				keyQuota: { limit: 2, period: "month" },
			},
		],
	});
	const service = new SearchService(loaded, new HttpClient(loaded, { usage, clock: () => now }));

	// 1. 并发 5 个请求，单 key 限额 2：只发 2 个真实请求，其余 3 个立即被 quota 拦截。
	const pending = Promise.allSettled(
		Array.from({ length: 5 }, (_, index) => service.search({ query: `并发${index}`, instance: "tc" })),
	);
	try {
		await Promise.race([admitted.wait, pending.then(() => assert.fail("预期两个请求同时到达本机服务"))]);
		assert.equal(usage.snapshotOne("tencent", "sk-only", { limit: 2, period: "month" }).inFlight, 2);
	} finally {
		respond.open();
	}
	const results = await pending;
	assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
	const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
	assert.equal(rejected.length, 3);
	for (const item of rejected) {
		assert.ok(item.reason instanceof ProviderError);
		assert.equal(item.reason.code, "quota");
	}
	assert.equal(server.requests.length, 2);

	// 2. HTTP 429 与腾讯业务错误均不扣额度，且业务错误在多密钥池内自动切换下一把 key。
	const loaded2 = resolveConfig({
		instances: [
			{
				id: "tc2",
				preset: "tencent",
				mode: "sdk",
				baseUrl: server.base,
				keys: ["sk-bad", "sk-good"],
				keyQuota: { limit: 3, period: "month" },
			},
		],
	});
	const service2 = new SearchService(loaded2, new HttpClient(loaded2, { usage, clock: () => now }));

	mode = "http-429";
	const err429 = await rejection(service2.search({ query: "限流", instance: "tc2" }));
	assert.equal(err429.code, "rateLimit");
	assert.equal(usage.snapshotOne("tencent", "sk-bad", { limit: 3, period: "month" }).used, 0);
	assert.equal(usage.snapshotOne("tencent", "sk-good", { limit: 3, period: "month" }).used, 0);

	mode = "biz-error";
	const okAfterRotate = await service2.search({ query: "业务错误切换", instance: "tc2" });
	assert.equal(okAfterRotate.instance, "tc2");
	assert.equal(usage.snapshotOne("tencent", "sk-bad", { limit: 3, period: "month" }).used, 0);
	assert.equal(usage.snapshotOne("tencent", "sk-good", { limit: 3, period: "month" }).used, 1);

	// 3. 超时按保守策略计入额度，防止后付费漏计。
	mode = "timeout";
	const loaded3 = resolveConfig({
		instances: [
			{
				id: "tc3",
				preset: "tencent",
				mode: "sdk",
				baseUrl: server.base,
				keys: ["sk-timeout"],
				keyQuota: { limit: 2, period: "month" },
			},
		],
		limits: { timeoutMs: 60 },
	});
	const service3 = new SearchService(loaded3, new HttpClient(loaded3, { usage, clock: () => now }));
	const errTimeout = await rejection(service3.search({ query: "超时测试", instance: "tc3" }));
	assert.equal(errTimeout.code, "timeout");
	assert.equal(usage.snapshotOne("tencent", "sk-timeout", { limit: 2, period: "month" }).used, 1);
});
