import test from "node:test";
import assert from "node:assert/strict";
import { KeyPool, KeyPoolExhausted, cooldownClassFor, maskKey } from "../src/key-pool.ts";

test("凭证去重后保留配置顺序，重复个数单独记录", () => {
	const pool = new KeyPool(["k1", "k2", "k1", " ", "k2"]);
	assert.equal(pool.size, 2);
	assert.equal(pool.duplicates, 2);
	assert.deepEqual(pool.snapshot().map((state) => state.masked), ["***", "***"]);
});

test("按轮询游标顺序取凭证", () => {
	const pool = new KeyPool(["k1", "k2", "k3"]);
	assert.equal(pool.acquire(), "k1");
	assert.equal(pool.acquire(), "k2");
	assert.equal(pool.acquire(), "k3");
	assert.equal(pool.acquire(), "k1");
});

test("acquire 跳过本次请求已试过的凭证", () => {
	const pool = new KeyPool(["k1", "k2"]);
	const attempted = new Set<string>();
	attempted.add(pool.acquire(attempted));
	attempted.add(pool.acquire(attempted));
	assert.throws(() => pool.acquire(attempted), KeyPoolExhausted);
});

test("池内凭证全部尝试后抛 KeyPoolExhausted，错误信息含池大小", () => {
	const pool = new KeyPool(["k1", "k2", "k3"]);
	assert.throws(
		() => pool.acquire(["k1", "k2", "k3"]),
		(error: unknown) =>
			error instanceof KeyPoolExhausted && error.size === 3 && /共 3 个/.test(error.message),
	);
});

test("冷却只影响顺序：全部冷却时回退最早到期的凭证", () => {
	let now = 1_000_000;
	const pool = new KeyPool(["k1", "k2"], { cooldownSeconds: 60, clock: () => now });
	pool.markFailure("k1", "rateLimit", 30);
	pool.markFailure("k2", "rateLimit", 10);

	// 两把都在冷却期内，退到最早到期的 k2，仍然放行。
	assert.equal(pool.acquire(), "k2");

	now = 1_011_000;
	assert.equal(pool.acquire(), "k2");

	const states = pool.snapshot();
	assert.equal(states[0]?.cooling, true);
	assert.equal(states[0]?.reason, "RATE_LIMIT");
	assert.equal(states[0]?.cooldownSecondsLeft, 19);
	assert.equal(states[1]?.cooling, false);
});

test("Retry-After 优先于实例冷却时长，AUTH/QUOTA/RATE_LIMIT 都进冷却", () => {
	let now = 0;
	const pool = new KeyPool(["k1", "k2", "k3"], { cooldownSeconds: 600, clock: () => now });
	pool.markFailure("k1", "auth");
	pool.markFailure("k2", "quota", 5);
	pool.markFailure("k3", "server");

	const [auth, quota, server] = pool.snapshot();
	assert.equal(auth?.reason, "AUTH");
	assert.equal(auth?.cooldownSecondsLeft, 600);
	assert.equal(quota?.reason, "QUOTA");
	assert.equal(quota?.cooldownSecondsLeft, 5);
	assert.equal(server?.cooling, false);
});

test("成功后清除冷却", () => {
	let now = 0;
	const pool = new KeyPool(["k1"], { cooldownSeconds: 600, clock: () => now });
	pool.markFailure("k1", "rateLimit");
	assert.equal(pool.snapshot()[0]?.cooling, true);
	pool.markSuccess("k1");
	assert.equal(pool.snapshot()[0]?.cooling, false);
	assert.equal(pool.snapshot()[0]?.reason, undefined);
});

test("错误类到冷却分类的映射", () => {
	assert.equal(cooldownClassFor("auth"), "AUTH");
	assert.equal(cooldownClassFor("quota"), "QUOTA");
	assert.equal(cooldownClassFor("rateLimit"), "RATE_LIMIT");
	assert.equal(cooldownClassFor("server"), undefined);
	assert.equal(cooldownClassFor("network"), undefined);
	assert.equal(cooldownClassFor("timeout"), undefined);
	assert.equal(cooldownClassFor("invalidRequest"), undefined);
	assert.equal(cooldownClassFor("aborted"), undefined);
});

test("凭证摘要只保留前四位", () => {
	assert.equal(maskKey("sk-1234567890"), "sk-1***");
	assert.equal(maskKey("short"), "***");
});
