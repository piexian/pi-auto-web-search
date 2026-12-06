import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { calendarWindow, keyFingerprint, UsageStore } from "../src/key-quota.ts";
import { createSearchTool, SearchRuntime } from "../src/tools.ts";
import { barrier, sendJson, startMockServer } from "./mock-server.ts";

const key = "synthetic-shared-key";
const quota = { limit: 1, period: "month" };
const fixture = new URL("./fixtures/quota-worker.ts", import.meta.url);
const okBody = { results: [{ title: "Page", url: "https://example.com", raw_content: "Page" }] };

type Reply = { ok: boolean; value?: unknown; code?: string; error?: string; storage?: string };

function ledger(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-quota-process-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "search-usage.json");
}

function replyFrom(child: ChildProcess): Promise<Reply> {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			clearTimeout(timer);
			child.off("message", message);
			child.off("exit", exited);
			child.off("error", failed);
		};
		const message = (reply: Reply) => { cleanup(); resolve(reply); };
		const failed = (error: Error) => { cleanup(); reject(error); };
		const exited = () => failed(new Error("配额测试子进程已退出"));
		const timer = setTimeout(() => failed(new Error("等待配额测试子进程 IPC 超时")), 15_000);
		child.once("message", message).once("exit", exited).once("error", failed);
	});
}

async function worker(t: TestContext, path: string) {
	const child = fork(fixture, [path], { execArgv: [], env: { TZ: "UTC" }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		await exited;
	};
	t.after(stop);
	assert.deepEqual(await replyFrom(child), { ok: true, value: "ready" });
	return {
		stop, abort: () => child.send("abort"),
		run(action: string, args: Record<string, unknown> = {}) {
			const reply = replyFrom(child);
			child.send({ action, ...args });
			return reply;
		},
	};
}

test("两个独立进程争用最后一个名额，在途请求不持锁且只有一次 HTTP", async (t) => {
	const path = ledger(t);
	const admitted = barrier();
	const respond = barrier();
	const server = await startMockServer(async (_req, res) => { admitted.open(); await respond.wait; sendJson(res, 200, okBody); });
	t.after(() => server.close());
	const clients = await Promise.all([worker(t, path), worker(t, path)]);
	const calls = clients.map((client, i) => client.run("call", { base: server.base, operation: i ? "search" : "fetch" }));
	try {
		const arrived = Promise.race([admitted.wait, Promise.all(calls).then(() => assert.fail("预期本机服务收到一个请求"))]);
		const [blocked] = await Promise.all([Promise.race(calls), arrived]);
		assert.equal(blocked.code, "quota");
		const snap = new UsageStore({ filePath: path }).snapshotOne("tavily", key, quota);
		assert.equal(snap.inFlight, 1);
		assert.equal(snap.remaining, 0);
	} finally { respond.open(); }
	assert.equal((await Promise.all(calls)).filter((reply) => reply.ok).length, 1);
	assert.equal(server.requests.length, 1);
	assert.equal(new UsageStore({ filePath: path }).snapshotOne("tavily", key, quota).used, 1);
});

test("旧 v1 计数延续，多个进程并发修改不同键不会覆盖，旁文件与台账保持私有", async (t) => {
	const path = ledger(t);
	const server = await startMockServer((req, res) => sendJson(res, 200, req.path.endsWith("/map") ? { results: ["https://example.com/"] } : okBody));
	t.after(() => server.close());
	const now = Date.UTC(2026, 10, 15);
	const keys = ["synthetic-alpha-credential", "synthetic-beta-credential"];
	writeFileSync(path, JSON.stringify({ version: 1, keys: { [keyFingerprint("tavily", keys[0]!)]: {
		preset: "tavily", masked: "synt***", period: "month", ...calendarWindow("month", now), count: 4, updatedAt: now,
	} } }), { mode: 0o600 });
	const clients = await Promise.all(keys.map(() => worker(t, path)));
	await Promise.all(clients.map(async (client, i) => {
		for (let n = 0; n < 8; n++) {
			const result = await client.run("call", { key: keys[i], limit: 16, now, base: server.base, operation: i ? "map" : "fetch" });
			assert.ok(result.ok, result.error);
		}
	}));
	assert.equal(server.requests.length, 16);
	const store = new UsageStore({ filePath: path, clock: () => now });
	assert.deepEqual(store.snapshot("tavily", keys, { ...quota, limit: 16 }).map((s) => [s.used, s.inFlight]), [[12, 0], [8, 0]]);
	const raw = readFileSync(path, "utf8");
	assert.equal(JSON.parse(raw).version, 1);
	for (const secret of keys) assert.ok(raw.includes(keyFingerprint("tavily", secret)) && !raw.includes(secret));
	for (const file of [path, `${path}.lock.sqlite`]) assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("明确失败和取消退还预占，其他进程可以使用同一名额", async (t) => {
	const path = ledger(t);
	const entered = barrier();
	const server = await startMockServer((_req, res) => {
		if (server.requests.length === 1) return sendJson(res, 400, { detail: "rejected" });
		if (server.requests.length === 2) { entered.open(); return; }
		sendJson(res, 200, okBody);
	});
	t.after(() => server.close());
	const [a, b] = await Promise.all([worker(t, path), worker(t, path)]);
	assert.equal((await a.run("call", { base: server.base })).code, "invalidRequest");
	const pending = b.run("call", { base: server.base });
	await Promise.race([entered.wait, pending.then(() => assert.fail("请求在取消前没有到达本机服务"))]);
	b.abort();
	assert.equal((await pending).code, "aborted");
	assert.ok((await a.run("call", { base: server.base })).ok);
	assert.equal(server.requests.length, 3);
});

for (const status of [200, 400]) {
	test(`在途请求返回 HTTP ${status} 前，另一进程校准或清零都不能释放它的名额`, async (t) => {
		const path = ledger(t);
		const admitted = barrier();
		const respond = barrier();
		const server = await startMockServer(async (_req, res) => {
			if (server.requests.length === 1) {
				admitted.open();
				await respond.wait;
				sendJson(res, status, status === 200 ? okBody : { detail: "rejected" });
			} else {
				sendJson(res, 200, okBody);
			}
		});
		t.after(() => server.close());
		const [a, b] = await Promise.all([worker(t, path), worker(t, path)]);
		const now = Date.UTC(2026, 10, 15);
		const call = { base: server.base, now };
		const store = new UsageStore({ filePath: path, clock: () => now });
		const entry = () => JSON.parse(readFileSync(path, "utf8")).keys[keyFingerprint("tavily", key)];
		const pending = a.run("call", call);
		const finalConfirmed = status === 200 ? 0 : 2;
		try {
			await Promise.race([admitted.wait, pending.then(() => assert.fail("A 的请求没有到达本机服务"))]);
			const original = entry();
			assert.equal(original.pending.length, 1);
			for (const confirmed of [0, 3, finalConfirmed]) {
				const calibrated = await b.run("calibrate", { now, count: confirmed });
				assert.ok(calibrated.ok, calibrated.error);
				const second = await b.run("call", call);
				assert.equal(server.requests.length, 1, "校准后不能发出第二个 HTTP 请求");
				assert.equal(second.code, "quota");
				assert.deepEqual(entry().pending, original.pending);
				assert.equal(entry().count, confirmed + 1);
				const snapshot = store.snapshotOne("tavily", key, quota);
				assert.deepEqual([snapshot.used, snapshot.inFlight, snapshot.remaining], [confirmed, 1, 0]);
			}
		} finally {
			respond.open();
			await pending;
		}
		const result = await pending;
		if (status === 200) assert.ok(result.ok, result.error);
		else assert.equal(result.code, "invalidRequest");
		const settled = store.snapshotOne("tavily", key, quota);
		assert.deepEqual([settled.used, settled.inFlight], [finalConfirmed + (status === 200 ? 1 : 0), 0]);
		assert.equal(server.requests.length, 1);
		assert.ok((await b.run("calibrate", { now, count: 0 })).ok);
		assert.equal(entry(), undefined);
	});
}

test("进程在请求到达后退出，清零不释放遗留预占，下一周期恢复调用", async (t) => {
	const path = ledger(t);
	const entered = barrier();
	const server = await startMockServer((_req, res) => {
		if (server.requests.length === 1) { entered.open(); return; }
		sendJson(res, 200, okBody);
	});
	t.after(() => server.close());
	const [a, b] = await Promise.all([worker(t, path), worker(t, path)]);
	const now = Date.UTC(2026, 10, 15);
	const pending = assert.rejects(a.run("call", { base: server.base, now }), /已退出/);
	await Promise.race([entered.wait, pending.then(() => assert.fail("请求在终止进程前没有到达本机服务"))]);
	await a.stop();
	await pending;
	const later = now + 86_400_000;
	assert.equal((await b.run("call", { base: server.base, now: later })).code, "quota");
	assert.equal(server.requests.length, 1);
	assert.ok((await b.run("calibrate", { now: later, count: 0 })).ok);
	assert.equal((await b.run("call", { base: server.base, now: later })).code, "quota");
	assert.equal(server.requests.length, 1);
	assert.ok((await b.run("call", { base: server.base, now: Date.UTC(2026, 11, 1) })).ok);
	assert.equal(server.requests.length, 2);
});

test("跨窗与校准后的迟到结算只认原预占；提交和退款均幂等", async (t) => {
	const path = ledger(t);
	const [a, b] = await Promise.all([worker(t, path), worker(t, path)]);
	const nov = Date.UTC(2026, 10, 15);
	const dec = Date.UTC(2026, 11, 15);
	for (const period of ["month", "24h"]) {
		const params = { period, key: `window-${period}` };
		assert.equal((await a.run("reserve", { ...params, now: nov })).value, true);
		assert.equal((await b.run("reserve", { ...params, now: dec })).value, true);
		assert.ok((await a.run("commit", { now: dec })).ok);
		const afterRotation = await a.run("snapshot", { ...params, now: dec });
		assert.ok(afterRotation.ok, afterRotation.error);
		assert.equal((afterRotation.value as { inFlight: number }).inFlight, 1);
		assert.ok((await a.run("calibrate", { ...params, now: dec, count: 0 })).ok);
		assert.equal((await a.run("reserve", { ...params, now: dec })).value, false);
		assert.equal((await a.run("reserve", { ...params, now: dec, limit: 2 })).value, true);
		const overflow = await b.run("calibrate", { ...params, now: dec, count: Number.MAX_SAFE_INTEGER });
		assert.equal(overflow.ok, false);
		assert.match(overflow.error ?? "", /安全整数/);
		assert.ok((await b.run("calibrate", { ...params, now: dec, count: 0 })).ok);
		assert.ok((await b.run("release", { now: dec })).ok);
		assert.ok((await b.run("release", { now: dec })).ok);
		const store = new UsageStore({ filePath: path, clock: () => dec });
		const snapshot = () => store.snapshotOne("tavily", params.key, { limit: 1, period });
		assert.equal(snapshot().inFlight, 1);
		assert.ok((await a.run("commit", { now: dec })).ok);
		assert.ok((await a.run("commit", { now: dec })).ok);
		assert.ok((await a.run("release", { now: dec })).ok);
		assert.deepEqual([snapshot().used, snapshot().inFlight], [1, 0]);
	}
});

test("写锁竞争有界，读取、校准与业务请求均不会绕锁；锁主退出后可继续", async (t) => {
	const path = ledger(t);
	const store = new UsageStore({ filePath: path });
	assert.equal(store.snapshotOne("tavily", key, quota).used, 0);
	assert.deepEqual(readdirSync(dirname(path)), []);
	store.setUsage("tavily", key, quota, 0);
	const lockInode = statSync(`${path}.lock.sqlite`).ino;
	const [owner, caller] = await Promise.all([worker(t, path), worker(t, path)]);
	assert.ok((await owner.run("lock")).ok);
	const server = await startMockServer((_req, res) => sendJson(res, 200, okBody));
	t.after(() => server.close());
	const started = Date.now();
	assert.equal((await caller.run("call", { base: server.base, fallback: true })).storage, "预占");
	assert.ok(Date.now() - started < 10_000);
	assert.equal((await caller.run("snapshot")).storage, "读取");
	assert.equal((await caller.run("calibrate", { count: 1 })).storage, "校准");
	assert.equal(server.requests.length, 0);
	await owner.stop();
	assert.ok((await caller.run("call", { base: server.base })).ok);
	assert.equal(statSync(`${path}.lock.sqlite`).ino, lockInode);
});

async function failedSettlement(t: TestContext, status: number) {
	const path = ledger(t);
	const owner = await worker(t, path);
	const server = await startMockServer(async (_req, res) => {
		await owner.run("lock");
		sendJson(res, status, status === 200 ? okBody : { detail: "private-upstream-error" });
	});
	t.after(() => server.close());
	const configPath = join(dirname(path), "search.json");
	writeFileSync(configPath, JSON.stringify({ instances: [
		{ id: "private-first", preset: "tavily", keys: [key], baseUrl: `${server.base}/first`, keyQuota: quota },
		{ id: "private-next", preset: "tavily", keys: ["local-backup"], baseUrl: `${server.base}/next` },
	], failover: { on: ["invalidRequest", "network", "server"], stopOn: ["aborted"] } }));
	const runtime = new SearchRuntime({ configPath, env: {} });
	const result = await createSearchTool(runtime).execute("id", { query: "q" }, undefined, undefined, {} as ExtensionToolContext);
	assert.equal(result.isError, true);
	const output = result.structuredContent as { error: string; attempts: unknown[]; unattempted: unknown[] };
	assert.match(output.error, /本地配额结算失败/);
	assert.deepEqual(output.attempts, status === 200 ? [] : [{ provider: "tavily", code: "server", status }]);
	assert.deepEqual(output.unattempted, [{ provider: "tavily" }]);
	assert.ok(result.details.error?.includes(path));
	assert.doesNotMatch(JSON.stringify([result.content, output]), /private-|search-usage|synthetic-shared-key/);
	assert.deepEqual(server.requests.map((r) => r.path), ["/first/search"]);
	assert.equal(runtime.lastFailure("private-first"), status === 200 ? undefined : "server 503");
	await owner.stop();
	const snapshot = runtime.usage.snapshotOne("tavily", key, quota);
	assert.deepEqual([snapshot.inFlight, snapshot.remaining], [1, 0]);
}

for (const status of [200, 503]) {
	test(`上游 HTTP ${status} 后结算失败是本地存储错误，保留真实尝试且不重发`, (t) => failedSettlement(t, status));
}

test("初始化运行时、查询空台账和未启用限额的请求不创建用量或锁文件", async (t) => {
	const path = ledger(t);
	const server = await startMockServer((_req, res) => sendJson(res, 200, okBody));
	t.after(() => server.close());
	const configPath = join(dirname(path), "search.json");
	writeFileSync(configPath, JSON.stringify({ instances: [{ id: "free", preset: "tavily", baseUrl: server.base, keys: ["local-test"] }] }));
	const runtime = new SearchRuntime({ configPath, env: {} });
	assert.equal(runtime.usage.snapshotOne("tavily", key, quota).remaining, 1);
	const result = await createSearchTool(runtime).execute("id", { query: "q" }, undefined, undefined, {} as ExtensionToolContext);
	assert.ok(!result.isError);
	assert.equal(server.requests.length, 1);
	assert.deepEqual(readdirSync(dirname(path)), ["search.json"]);
});

test("损坏台账在发送前阻断，不能重置为零或切换到不计费的后备实例", async (t) => {
	const path = ledger(t);
	const client = await worker(t, path);
	const server = await startMockServer((_req, res) => sendJson(res, 200, okBody));
	t.after(() => server.close());
	const window = calendarWindow("month", Date.now());
	const badReservation = JSON.stringify({ version: 1, keys: { [keyFingerprint("tavily", key)]: {
		preset: "tavily", masked: "synt***", period: "month", ...window, count: 0, updatedAt: Date.now(), pending: ["not-a-valid-id"],
	} } });
	for (const broken of ["", "{", '{"version":1,"keys":{"bad":{}}}', badReservation]) {
		writeFileSync(path, broken, { mode: 0o600 });
		const result = await client.run("call", { base: server.base, fallback: true });
		assert.equal(result.storage, "预占");
		assert.equal(readFileSync(path, "utf8"), broken);
	}
	assert.equal(server.requests.length, 0);
	assert.ok(existsSync(`${path}.lock.sqlite`));
});
