import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { ConfigStore } from "../src/config.ts";

const worker = fileURLToPath(new URL("./fixtures/config-worker.ts", import.meta.url));

type Worker = {
	child: ChildProcess;
	done: Promise<void>;
};

function runWorker(
	configPath: string,
	mode: "config" | "backfill" | "oauth",
	field: string,
	value: number,
	startedPath: string,
	mutatedPath: string,
	releasePath: string,
	donePath: string,
): Worker {
	const child = spawn(
		process.execPath,
		[worker, configPath, mode, field, String(value), startedPath, mutatedPath, releasePath, donePath],
		{ env: { ...process.env, TZ: "UTC" }, stdio: ["ignore", "ignore", "pipe"] },
	);
	let stderr = "";
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
	const done = new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) resolve();
			else reject(new Error(`配置锁测试子进程退出：code=${code} signal=${signal} ${stderr}`));
		});
	});
	return { child, done };
}

async function waitForFile(path: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!existsSync(path) && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return existsSync(path);
}

function configPath(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-config-process-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return join(dir, "search.json");
}

test("配置写入跨进程串行化并保留两个修改", async (t) => {
	const path = configPath(t);
	const dir = dirname(path);
	const marker = (name: string) => join(dir, name);
	writeFileSync(
		path,
		"\uFEFF{\r\n  // 保留配置注释\r\n  \"instances\": [{ \"id\": \"anysearch\", \"preset\": \"anysearch\", \"keys\": [] }],\r\n  \"limits\": { \"maxResults\": 20, \"maxPages\": 3 }\r\n}\r\n",
		{ mode: 0o600 },
	);

	const first = runWorker(path, "config", "maxResults", 5, marker("first-started"), marker("first-mutated"), marker("first-release"), marker("first-done"));
	const children = [first.child];
	t.after(() => {
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	});
	assert.equal(await waitForFile(marker("first-mutated"), 5_000), true);

	const second = runWorker(path, "config", "maxPages", 7, marker("second-started"), marker("second-mutated"), marker("second-release"), marker("second-done"));
	children.push(second.child);
	assert.equal(await waitForFile(marker("second-started"), 5_000), true);
	const secondEnteredBeforeRelease = await waitForFile(marker("second-mutated"), 250);
	writeFileSync(marker("first-release"), "done", "utf8");
	assert.equal(await waitForFile(marker("second-mutated"), 5_000), true);
	writeFileSync(marker("second-release"), "done", "utf8");
	await Promise.all([first.done, second.done]);

	assert.equal(secondEnteredBeforeRelease, false);
	const raw = readFileSync(path, "utf8");
	assert.ok(raw.startsWith("\uFEFF"));
	assert.doesNotMatch(raw, /(?<!\r)\n/);
	assert.match(raw, /保留配置注释/);
	const loaded = new ConfigStore(path).load({});
	const limits = loaded.file.limits as { maxResults?: number; maxPages?: number };
	assert.equal(limits.maxResults, 5);
	assert.equal(limits.maxPages, 7);
	assert.equal(statSync(join(dir, "search-oauth.lock.sqlite")).mode & 0o777, 0o600);
});

test("配置写入与 OAuth 回填共用稳定锁", async (t) => {
	const path = configPath(t);
	const dir = dirname(path);
	const marker = (name: string) => join(dir, name);
	writeFileSync(path, JSON.stringify({
		instances: [
			{ id: "target", preset: "cloudflare", accountId: "acct-old", oauthBackfilledAccountId: "acct-old" },
			{ id: "wait", preset: "anysearch", keys: ["${WAIT}"] },
		],
		limits: {},
	}));

	const first = runWorker(path, "config", "maxResults", 5, marker("config-started"), marker("config-mutated"), marker("config-release"), marker("config-done"));
	const children = [first.child];
	t.after(() => {
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	});
	assert.equal(await waitForFile(marker("config-mutated"), 5_000), true);

	const second = runWorker(path, "backfill", "unused", 0, marker("backfill-started"), marker("backfill-mutated"), marker("backfill-release"), marker("backfill-done"));
	children.push(second.child);
	assert.equal(await waitForFile(marker("backfill-started"), 5_000), true);
	const backfillEnteredBeforeRelease = await waitForFile(marker("backfill-mutated"), 250);
	writeFileSync(marker("config-release"), "done", "utf8");
	assert.equal(await waitForFile(marker("backfill-mutated"), 5_000), true);
	writeFileSync(marker("backfill-release"), "done", "utf8");
	await Promise.all([first.done, second.done]);

	assert.equal(backfillEnteredBeforeRelease, false);
	assert.equal(existsSync(`${path}.lock.sqlite`), false);
	assert.equal(statSync(join(dir, "search-oauth.lock.sqlite")).mode & 0o777, 0o600);
	assert.match(readFileSync(path, "utf8"), /acct-new/);
});

test("自定义 OAuth tokenDir 与配置写入共用配置目录锁", async (t) => {
	const path = configPath(t);
	const dir = dirname(path);
	const tokenDir = join(dir, "custom-oauth");
	const marker = (name: string) => join(dir, name);
	writeFileSync(path, JSON.stringify({
		instances: [{ id: "wait", preset: "anysearch", keys: [] }],
		limits: {},
	}));

	const first = runWorker(path, "config", "maxResults", 5, marker("config-started"), marker("config-mutated"), marker("config-release"), marker("config-done"));
	const children = [first.child];
	t.after(() => {
		for (const child of children) {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	});
	assert.equal(await waitForFile(marker("config-mutated"), 5_000), true);

	const second = runWorker(path, "oauth", tokenDir, 0, marker("oauth-started"), marker("oauth-mutated"), marker("oauth-release"), marker("oauth-done"));
	children.push(second.child);
	assert.equal(await waitForFile(marker("oauth-started"), 5_000), true);
	assert.equal(await waitForFile(marker("oauth-done"), 250), false);
	assert.equal(existsSync(join(tokenDir, "cf-main+acct-test.json")), false);

	writeFileSync(marker("config-release"), "done", "utf8");
	assert.equal(await waitForFile(marker("oauth-done"), 5_000), true);
	await Promise.all([first.done, second.done]);

	assert.equal(existsSync(join(tokenDir, "cf-main+acct-test.json")), true);
	assert.equal(statSync(join(dir, "search-oauth.lock.sqlite")).mode & 0o777, 0o600);
});
