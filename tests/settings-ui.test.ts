import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionCommandContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { createSearchCommand, createSearchTool, SearchRuntime, statusText } from "../src/tools.ts";
import { formatResetTime } from "../src/key-quota.ts";
import {
	ChainOrderDialog,
	globalSettingLabels,
	instanceRows,
	KeyManagerDialog,
	mainMenuLabels,
	maskedKey,
	openSearchPanel,
	PANEL_CHOICES,
} from "../src/settings-ui.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

type Step =
	| { kind: "select"; value: string | undefined }
	| { kind: "input"; value: string | undefined }
	| { kind: "confirm"; value: boolean };

interface FakeUi {
	ctx: ExtensionCommandContext;
	calls: string[];
	notices: { message: string; type?: string }[];
	/** 输入框标题与默认值，用来确认占位符。 */
	prompts: string[];
	/** 每次 select 提供的候选，用来确认字段是否出现。 */
	menus: string[][];
	remaining(): number;
}

interface Harness {
	dir: string;
	configPath: string;
	runtime: SearchRuntime;
}

/** 假 UI：按脚本顺序返回，步骤类型不符直接让测试失败。 */
function fakeContext(script: Step[], mode = "tui", hasUI = true): FakeUi {
	const queue = [...script];
	const calls: string[] = [];
	const notices: { message: string; type?: string }[] = [];
	const prompts: string[] = [];
	const menus: string[][] = [];
	const take = (kind: Step["kind"], title: string): Step => {
		calls.push(`${kind}:${title}`);
		const step = queue.shift();
		assert.ok(step, `脚本已用完，收到 ${kind}：${title}`);
		assert.equal(step.kind, kind, `期望 ${step.kind}，收到 ${kind}：${title}`);
		return step;
	};
	const ctx = {
		mode,
		hasUI,
		ui: {
			select: async (title: string, choices?: readonly string[]) => {
				menus.push([...(choices ?? [])]);
				return (take("select", title) as { value: string | undefined }).value;
			},
			input: async (title: string, defaultValue?: string) => {
				prompts.push(`${title}|${defaultValue ?? ""}`);
				return (take("input", title) as { value: string | undefined }).value;
			},
			confirm: async (title: string) => (take("confirm", title) as { value: boolean }).value,
			notify: (message: string, type?: string) => notices.push({ message, type }),
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, calls, notices, prompts, menus, remaining: () => queue.length };
}

function harness(
	instances: unknown[],
	extra: Record<string, unknown> = {},
	env: NodeJS.ProcessEnv = {},
): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-settings-"));
	const configPath = join(dir, "search.json");
	writeFileSync(configPath, `${JSON.stringify({ instances, ...extra }, null, 2)}\n`, "utf8");
	return { dir, configPath, runtime: new SearchRuntime({ configPath, env }) };
}

function anysearch(id: string, base: string): Record<string, unknown> {
	return { id, preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] };
}

function rowsOf(harness: Harness): { id: string; label: string }[] {
	const { config, service } = harness.runtime.snapshot();
	return instanceRows(harness.runtime, config, service);
}

function labelOf(harness: Harness, id: string): string {
	const row = rowsOf(harness).find((item) => item.id === id);
	assert.ok(row, `缺少实例 ${id}`);
	return row.label;
}

function providersMenuOf(runtime: SearchRuntime): string {
	return mainMenuLabels(runtime.snapshot().config).providers;
}

function searchPriorityMenuOf(runtime: SearchRuntime): string {
	return mainMenuLabels(runtime.snapshot().config).searchPriority;
}

function fetchPriorityMenuOf(runtime: SearchRuntime): string {
	return mainMenuLabels(runtime.snapshot().config).fetchPriority;
}

function globalSettingsMenuOf(runtime: SearchRuntime): string {
	return mainMenuLabels(runtime.snapshot().config).globalSettings;
}

test("面板三步新建：供应商、接入模式、凭据，写入保留 JSONC 注释", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-settings-"));
	const configPath = join(dir, "search.json");
	const original =
		'// 说明\n{\n  "instances": [\n    { "id": "anon", "preset": "anysearch", "mode": "sdk", "keys": [] }\n  ]\n}\n';
	writeFileSync(configPath, original, "utf8");
	const runtime = new SearchRuntime({ configPath, env: {} });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const fake = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "tavily" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "tavily-main" },
		{ kind: "input", value: "${TAVILY_API_KEY}" },
		{ kind: "select", value: PANEL_CHOICES.keysDone },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(fake.ctx, { source: runtime });

	assert.equal(fake.remaining(), 0);
	assert.match(fake.calls[2] ?? "", /^select:供应商$/);
	assert.match(fake.calls[3] ?? "", /^select:接入模式/);

	const written = readFileSync(configPath, "utf8");
	assert.match(written, /\/\/ 说明/);
	assert.doesNotMatch(written, /\r\n/);

	const config = runtime.snapshot().config;
	assert.deepEqual(config.instances.map((instance) => instance.id), ["anon", "tavily-main"]);
	const created = config.instances[1];
	assert.equal(created?.mode, "sdk");
	assert.equal(created?.status, "unconfigured");
	assert.match(fake.notices.at(-1)?.message ?? "", /已创建 tavily-main/);
	assert.match(fake.notices.at(-1)?.message ?? "", /TAVILY_API_KEY/);
});

test("面板新建 tencent 实例时在标题给出服务 API Key 说明与环境变量示例", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-settings-"));
	const configPath = join(dir, "search.json");
	writeFileSync(configPath, '{ "instances": [] }\n', "utf8");
	const runtime = new SearchRuntime({ configPath, env: {} });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const fake = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "tencent" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "tc" },
		{ kind: "input", value: "${TENCENTCLOUD_WSA_APIKEY}" },
		{ kind: "select", value: PANEL_CHOICES.keysDone },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(fake.ctx, { source: runtime });

	assert.equal(fake.remaining(), 0);
	const keyCall = fake.calls.find((call) => call.includes("腾讯云元宝搜索"));
	assert.ok(keyCall, `新建 tencent 缺少专属服务 API Key 说明标题：${fake.calls.join(" | ")}`);
	assert.match(keyCall, /服务 API KEY 方式/);
	assert.match(keyCall, /\$\{TENCENTCLOUD_WSA_APIKEY\}/);

	const created = runtime.snapshot().config.instances.find((instance) => instance.id === "tc");
	assert.ok(created);
	assert.equal(created.baseUrl, "https://api.wsa.cloud.tencent.com");
	assert.equal(created.status, "unconfigured");
	assert.match(fake.notices.at(-1)?.message ?? "", /TENCENTCLOUD_WSA_APIKEY/);
});

test("面板编辑凭据后列表打码，提示里不出现真实值", async (t) => {
	const h = harness(
		[{ id: "tavily-main", preset: "tavily", mode: "sdk", keys: ["${TAVILY_API_KEY}"] }],
		{},
		{ TAVILY_API_KEY: "sk-live-123456" },
	);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));
	assert.match(labelOf(h, "tavily-main"), /已配置/);

	const fake = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "tavily-main") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.keys },
		{ kind: "select", value: PANEL_CHOICES.keyReplace },
		{ kind: "input", value: "sk-test-abcd1234" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(fake.ctx, { source: h.runtime });

	assert.equal(fake.remaining(), 0);
	assert.match(readFileSync(h.configPath, "utf8"), /sk-test-abcd1234/);

	const label = labelOf(h, "tavily-main");
	assert.match(label, /凭据 1 组/);
	assert.doesNotMatch(label, /sk-t\*\*\*|abcd1234/);
	assert.ok(fake.calls.some((call) => call.includes("sk-t***")), "凭据管理页应展示打码摘要");
	assert.doesNotMatch(fake.calls.join("\n"), /sk-test-abcd1234/);
	assert.doesNotMatch(
		fake.notices.map((notice) => notice.message).join("\n"),
		/sk-test-abcd1234/,
	);
});

test("x_search 开关只在 xai 实例出现，写回顶层 xSearch", async (t) => {
	const h = harness([
		{ id: "xai", preset: "xai", mode: "sdk", keys: ["test-key"] },
		{ id: "a", preset: "anysearch", mode: "sdk", keys: [] },
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	const on = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "xai") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.xSearch },
		{ kind: "select", value: PANEL_CHOICES.xSearchOn },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(on.ctx, { source: h.runtime });
	assert.ok(on.menus.some((items) => items.includes(PANEL_CHOICES.xSearch)));
	assert.equal(h.runtime.snapshot().config.instances.find((instance) => instance.id === "xai")?.xSearch, true);
	assert.match(readFileSync(h.configPath, "utf8"), /"xSearch": true/);

	const off = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "xai") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.xSearch },
		{ kind: "select", value: PANEL_CHOICES.xSearchOff },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(off.ctx, { source: h.runtime });
	assert.equal(h.runtime.snapshot().config.instances.find((instance) => instance.id === "xai")?.xSearch, false);

	const other = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "a") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: undefined },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(other.ctx, { source: h.runtime });
	assert.ok(other.menus.every((items) => !items.includes(PANEL_CHOICES.xSearch)));
});

test("删除先确认并清理链引用，删到空仍是合法配置", async (t) => {
	const h = harness(
		[anysearch("a", "http://127.0.0.1:9"), anysearch("b", "http://127.0.0.1:9")],
		{ defaultChain: ["a", "b"], fetchChain: ["a", "b"] },
	);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));
	const before = readFileSync(h.configPath, "utf8");

	const cancelled = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "a") },
		{ kind: "select", value: PANEL_CHOICES.remove },
		{ kind: "confirm", value: false },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(cancelled.ctx, { source: h.runtime });
	assert.equal(readFileSync(h.configPath, "utf8"), before);
	assert.deepEqual(h.runtime.snapshot().config.instances.map((instance) => instance.id), ["a", "b"]);

	const confirmed = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "a") },
		{ kind: "select", value: PANEL_CHOICES.remove },
		{ kind: "confirm", value: true },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(confirmed.ctx, { source: h.runtime });
	const afterRemove = h.runtime.snapshot().config;
	assert.deepEqual(afterRemove.instances.map((instance) => instance.id), ["b"]);
	assert.deepEqual(afterRemove.searchChain, ["b"]);
	assert.deepEqual(afterRemove.fetchChain, ["b"]);

	const last = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "b") },
		{ kind: "select", value: PANEL_CHOICES.remove },
		{ kind: "confirm", value: true },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(last.ctx, { source: h.runtime });
	assert.match(last.notices.at(-1)?.message ?? "", /配置里没有实例了/);
	assert.deepEqual(h.runtime.snapshot().config.instances, []);
	const file = JSON.parse(readFileSync(h.configPath, "utf8")) as { instances: unknown[] };
	assert.deepEqual(file.instances, []);
});

test("凭证展示与缺变量提示都只给变量名", async (t) => {
	assert.equal(maskedKey("${TAVILY_API_KEY}"), "${TAVILY_API_KEY}");
	assert.equal(maskedKey("sk-abcdefgh"), "sk-a***");
	assert.equal(maskedKey("short"), "***");
	assert.equal(maskedKey("!disabled"), "!dis***");

	const h = harness(
		[
			{
				id: "tavily-pool",
				preset: "tavily",
				mode: "pool",
				baseUrl: "https://tavily.example.com",
				keys: ["${UNSET_KEY}"],
			},
		],
		{},
		{},
	);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	const label = labelOf(h, "tavily-pool");
	assert.match(label, /未配置（凭证变量未设置：UNSET_KEY）/);

	const fake = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: label },
		{ kind: "select", value: PANEL_CHOICES.test },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(fake.ctx, { source: h.runtime });
	assert.equal(fake.notices[0]?.type, "warning");
	assert.match(fake.notices[0]?.message ?? "", /无法测试 tavily-pool/);
	assert.match(fake.notices[0]?.message ?? "", /UNSET_KEY/);
});

test("非法输入与解析失败都不改动原文件", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-settings-"));
	const configPath = join(dir, "search.json");
	const original =
		'{\n  // 保留注释\n  "instances": [\n    { "id": "main", "preset": "anysearch", "mode": "sdk", "keys": [] }\n  ]\n}\n';
	writeFileSync(configPath, original, "utf8");
	const runtime = new SearchRuntime({ configPath, env: {} });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const duplicate = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "tavily" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "main" },
		{ kind: "input", value: "" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(duplicate.ctx, { source: runtime });
	assert.equal(readFileSync(configPath, "utf8"), original);
	assert.match(duplicate.notices.at(-1)?.message ?? "", /未写入：.*id 重复.*原文件未改动/);

	const badBaseUrl = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "tavily" },
		{ kind: "select", value: "pool" },
		{ kind: "input", value: "tavily-pool" },
		{ kind: "input", value: "${TAVILY_KEY}" },
		{ kind: "input", value: "ftp://bad.example.com" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(badBaseUrl.ctx, { source: runtime });
	assert.equal(readFileSync(configPath, "utf8"), original);
	assert.match(badBaseUrl.notices.at(-1)?.message ?? "", /未写入/);
	assert.match(badBaseUrl.notices.at(-1)?.message ?? "", /原文件未改动/);

	writeFileSync(configPath, "{ not json", "utf8");
	const broken = fakeContext([]);
	await openSearchPanel(broken.ctx, { source: runtime });
	assert.equal(readFileSync(configPath, "utf8"), "{ not json");
	assert.match(broken.notices[0]?.message ?? "", /读取配置失败/);
});

test("非 TUI 模式只打印状态，不调用面板", async (t) => {
	for (const [mode, hasUI] of [
		["print", false],
		["json", false],
		["rpc", true],
	] as const) {
		const h = harness([anysearch("main", "http://127.0.0.1:9")]);
		t.after(() => rmSync(h.dir, { recursive: true, force: true }));

		const calls: string[] = [];
		const notices: { message: string; type?: string }[] = [];
		const refuse = (name: string): never => {
			calls.push(name);
			throw new Error(`${mode} 模式不应调用 ${name}`);
		};
		const ctx = {
			mode,
			hasUI,
			ui: {
				select: async () => refuse("select"),
				input: async () => refuse("input"),
				confirm: async () => refuse("confirm"),
				notify: (message: string, type?: string) => notices.push({ message, type }),
			},
		} as unknown as ExtensionCommandContext;

		await createSearchCommand(h.runtime).handler("", ctx);
		assert.deepEqual(calls, []);
		assert.equal(notices.at(-1)?.type, "info");
		assert.match(notices.at(-1)?.message ?? "", /实例：/);
		assert.match(notices.at(-1)?.message ?? "", /\/search status/);
	}
});

test("/search status 与 test 行为保持不变", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, {
			code: 0,
			message: "ok",
			data: { results: [{ title: "ok", url: "https://example.com/ok" }] },
		}),
	);
	t.after(() => server.close());
	const h = harness([anysearch("main", server.base)]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	const calls: string[] = [];
	const notices: { message: string; type?: string }[] = [];
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			select: async () => {
				calls.push("select");
				return undefined;
			},
			input: async () => {
				calls.push("input");
				return undefined;
			},
			confirm: async () => {
				calls.push("confirm");
				return false;
			},
			notify: (message: string, type?: string) => notices.push({ message, type }),
		},
	} as unknown as ExtensionCommandContext;
	const command = createSearchCommand(h.runtime);

	await command.handler("status", ctx);
	assert.equal(notices.at(-1)?.type, "info");
	assert.match(notices.at(-1)?.message ?? "", /实例：/);
	assert.match(notices.at(-1)?.message ?? "", /已配置/);
	assert.deepEqual(calls, []);

	await command.handler("test", ctx);
	assert.match(notices.at(-1)?.message ?? "", /连接正常：main（anysearch）/);
	assert.equal(server.requests.length, 1);

	await command.handler("test missing", ctx);
	assert.equal(notices.at(-1)?.type, "error");
	assert.match(notices.at(-1)?.message ?? "", /未知实例/);

	await command.handler("bogus", ctx);
	assert.equal(notices.at(-1)?.type, "warning");
	assert.match(notices.at(-1)?.message ?? "", /用法：\/search/);
	assert.deepEqual(calls, []);
});

test("请求失败后列表显示冷却与上次错误", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 429, { message: "slow down" }, { "Retry-After": "120" }),
	);
	t.after(() => server.close());
	const h = harness([
		{ id: "main", preset: "anysearch", mode: "sdk", baseUrl: server.base, keys: ["sk-cool-0001"] },
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	const tool = createSearchTool(h.runtime);
	await tool.execute(
		"call-1",
		{ query: "q" },
		undefined,
		undefined,
		{} as unknown as ExtensionToolContext,
	);

	const label = labelOf(h, "main");
	assert.match(label, /冷却中 120s/);
	assert.match(label, /上次错误 rateLimit 429/);
	assert.match(label, /凭据 1 组/);
	assert.doesNotMatch(label, /sk-c\*\*\*|0001/);
});

test("只有启用的 OAuth 身份实例显示登录或登出操作", async (t) => {
	const instances = [
		{ id: "defaults" }, { id: "bound", accountId: "$ACCOUNT" },
		{ id: "static", keys: ["local-static"] }, { id: "declared", keys: ["${MISSING_TOKEN}"] },
		{ id: "disabled", enabled: false }, { id: "anonymous", auth: { type: "none" } },
		{ id: "pool", mode: "pool", baseUrl: "https://example.com" },
		{ id: "proxy", mode: "proxy", baseUrl: "https://example.com" }, { id: "other", preset: "tavily" },
	].map((entry) => ({ preset: "cloudflare", ...entry }));
	const h = harness(instances);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));
	for (const loggedIn of [false, true]) {
		if (loggedIn) {
			mkdirSync(h.runtime.oauthDir, { recursive: true, mode: 0o700 });
			for (const id of ["defaults", "bound"]) {
				writeFileSync(join(h.runtime.oauthDir, `${id}.json`), JSON.stringify({ access_token: "local-oauth", expires_at: Date.now() / 1000 + 3600 }));
			}
		}
		for (const { id } of instances) {
			const label = labelOf(h, id);
			const eligible = id === "defaults" || id === "bound";
			const ui = fakeContext([
				{ kind: "select", value: providersMenuOf(h.runtime) },
				{ kind: "select", value: label },
				{ kind: "select", value: PANEL_CHOICES.back },
				{ kind: "select", value: PANEL_CHOICES.back },
				{ kind: "select", value: undefined },
			]);
			await openSearchPanel(ui.ctx, { source: h.runtime });
			const actions = ui.menus[2]!;
			assert.equal(label.includes("OAuth 已登录"), loggedIn && eligible, id);
			assert.equal(actions.includes(PANEL_CHOICES.cfOAuthLogin), !loggedIn && eligible, id);
			assert.equal(actions.includes(PANEL_CHOICES.cfOAuthRelogin), loggedIn && eligible, id);
			assert.equal(actions.includes(PANEL_CHOICES.cfOAuthLogout), loggedIn && eligible, id);
		}
	}
	h.runtime.env.ACCOUNT = "acct-restored";
	h.runtime.reload();
	const edit = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "bound") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.accountId },
		{ kind: "input", value: undefined },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(edit.ctx, { source: h.runtime });
	assert.ok(edit.prompts.some((prompt) => prompt.endsWith("|$ACCOUNT")));
});

test("面板新建 cloudflare 实例走 OAuth 登录页、自动回填 accountId 并支持管理页登出", async (t) => {
	const oauthServer = await startMockServer((request, response) => {
		if (request.url.pathname.startsWith("/oauth2/token")) {
			sendJson(response, 200, {
				access_token: "cf-access-live",
				refresh_token: "cf-refresh-live",
				token_type: "bearer",
				expires_in: 3600,
				scope: "browser-rendering.write account-settings.read offline_access",
			});
			return;
		}
		if (request.url.pathname.startsWith("/accounts")) {
			sendJson(response, 200, { success: true, result: [{ id: "acct-cf-01" }] });
			return;
		}
		if (request.url.pathname.startsWith("/oauth2/revoke")) {
			sendJson(response, 200, { revoked: true });
			return;
		}
		sendJson(response, 404, { error: "not_found" });
	});
	t.after(() => oauthServer.close());

	const dir = mkdtempSync(join(tmpdir(), "pi-search-cf-ui-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "search.json");
	writeFileSync(
		configPath,
		`${JSON.stringify(
			{
				instances: [],
				cloudflareOAuth: {
					clientId: "cf-test-client",
					redirectUri: "https://browser-run.alxy.app/callback",
					authorizeUrl: `${oauthServer.base}/oauth2/auth`,
					tokenUrl: `${oauthServer.base}/oauth2/token`,
					scopes: "browser-rendering.write account-settings.read offline_access",
				},
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	const runtime = new SearchRuntime({
		configPath,
		env: {},
		oauthAccountsUrl: `${oauthServer.base}/accounts`,
		oauthRevokeUrl: `${oauthServer.base}/oauth2/revoke`,
	});

	// 1. 新建 cloudflare 实例并选择 OAuth 登录，粘贴完整回调链接完成授权。
	const createFake = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "cloudflare" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "cf-main" },
		{ kind: "select", value: PANEL_CHOICES.cfAuthOAuth },
		{ kind: "input", value: "https://browser-run.alxy.app/callback?code=auth-code-99" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(createFake.ctx, { source: runtime });

	assert.equal(createFake.remaining(), 0);
	assert.ok(createFake.menus.some((items) => items.includes(PANEL_CHOICES.cfAuthOAuth)));
	assert.ok(
		createFake.calls.some((call) => call.includes(`${oauthServer.base}/oauth2/auth`) && call.includes("code_challenge=")),
		`登录提示缺少授权链接：${createFake.calls.join(" | ")}`,
	);
	assert.match(createFake.notices.at(-1)?.message ?? "", /Cloudflare OAuth 登录成功/);
	assert.match(createFake.notices.at(-1)?.message ?? "", /acct-cf-01/);
	assert.doesNotMatch(createFake.notices.map((n) => n.message).join("\n"), /cf-access-live|cf-refresh-live/);

	const afterLogin = runtime.snapshot().config.instances.find((item) => item.id === "cf-main");
	assert.equal(afterLogin?.status, "ready");
	assert.equal(afterLogin?.accountId, "acct-cf-01");
	assert.match(readFileSync(configPath, "utf8"), /"accountId": "acct-cf-01"/);
	assert.deepEqual(readdirSync(runtime.oauthDir), ["cf-main+acct-cf-01.json"]);

	// 2. 已登录时列表带 OAuth 标记，管理页提供重新登录与退出登录。
	const h: Harness = { dir, configPath, runtime };
	const cfRow = labelOf(h, "cf-main");
	assert.match(cfRow, /已配置/);
	assert.match(cfRow, /OAuth 已登录/);

	const logoutFake = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: cfRow },
		{ kind: "select", value: PANEL_CHOICES.cfOAuthLogout },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(logoutFake.ctx, { source: runtime });
	assert.equal(logoutFake.remaining(), 0);
	assert.ok(logoutFake.menus.some((items) => items.includes(PANEL_CHOICES.cfOAuthRelogin)));
	assert.ok(logoutFake.menus.some((items) => items.includes(PANEL_CHOICES.cfOAuthLogout)));
	assert.match(logoutFake.notices.at(-1)?.message ?? "", /已退出 Cloudflare OAuth（cf-main）/);
	assert.equal(runtime.oauthToken("cf-main"), undefined);
	assert.deepEqual(readdirSync(runtime.oauthDir), []);
	assert.equal(runtime.snapshot().config.instances.find((item) => item.id === "cf-main")?.status, "unconfigured");

	// 3. /search login cloudflare 命令也能直接走登录流程（使用 TUI CloudflareLoginDialog 路径）。
	runtime.store.update((file) => { file.instances = [{ id: "static-only", preset: "cloudflare", keys: ["local-static"] }]; });
	runtime.reload();
	const staticConfig = readFileSync(configPath);
	let customOpened = false;
	let renderedLines: string[] = [];
	const cmdNotices: { message: string; type?: string }[] = [];
	const fakeTheme = {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const fakeKeybindings = { matches: () => false };
	const cmdCtx = {
		mode: "tui",
		hasUI: true,
		ui: {
			notify: (message: string, type?: string) => cmdNotices.push({ message, type }),
			custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
				customOpened = true;
				return new Promise((resolve) => {
					const fakeTui = { requestRender() {} };
					const dialog = factory(fakeTui, fakeTheme, fakeKeybindings, (result) => resolve(result)) as {
						render(width: number): string[];
						input?: { setValue(v: string): void; onSubmit?: () => void };
					};
					renderedLines = dialog.render(100);
					assert.ok(dialog && dialog.input, "应渲染 Cloudflare 登录组件并包含输入框");
					dialog.input.setValue("cmd-code-100");
					dialog.input.onSubmit?.();
				});
			},
		},
	} as unknown as ExtensionCommandContext;

	const cmd = createSearchCommand(runtime);
	await cmd.handler("login cloudflare", cmdCtx);
	assert.equal(customOpened, false);
	assert.match(cmdNotices.at(-1)?.message ?? "", /尚无可用的 Cloudflare OAuth 实例/);
	assert.deepEqual(readFileSync(configPath), staticConfig);

	runtime.store.update((file) => {
		file.instances = [
			{ id: "cf-cmd", preset: "cloudflare", keys: [] },
			{ id: "static-only", preset: "cloudflare", keys: ["local-static"] },
		];
	});
	runtime.reload();
	await cmd.handler("login cloudflare", cmdCtx);
	assert.equal(customOpened, true);
	assert.match(renderedLines.join("\n"), /Cloudflare OAuth 登录（cf-cmd）/);
	assert.match(renderedLines.join("\n"), /oauth2\/auth/);
	assert.match(cmdNotices.at(-1)?.message ?? "", /Cloudflare OAuth 登录成功（cf-cmd）/);
	assert.equal(runtime.oauthToken("cf-cmd")?.account_id, "acct-cf-01");
	assert.equal(runtime.snapshot().config.instances.find((item) => item.id === "static-only")?.accountId, undefined);
	await cmd.handler("logout cloudflare", cmdCtx);
	assert.match(cmdNotices.at(-1)?.message ?? "", /已退出 Cloudflare OAuth（cf-cmd）/);
	assert.equal(runtime.oauthToken("cf-cmd"), undefined);
});

test("支持多个 Cloudflare OAuth 实例独立登录、切换账号、登出与删除清理", async (t) => {
	let seq = 0;
	const accounts = ["acct-1", "acct-2", "acct-3"];
	const oauthServer = await startMockServer((request, response) => {
		if (request.url.pathname.startsWith("/oauth2/token")) {
			const n = ++seq;
			sendJson(response, 200, {
				access_token: `cf-at-${n}`,
				refresh_token: `cf-rt-${n}`,
				token_type: "bearer",
				expires_in: 3600,
				scope: "browser-rendering.write account-settings.read offline_access",
			});
			return;
		}
		if (request.url.pathname.startsWith("/accounts")) {
			const auth = request.headers.authorization ?? "";
			const idx = Number(auth.replace("Bearer cf-at-", "")) - 1;
			sendJson(response, 200, { success: true, result: [{ id: accounts[idx] ?? "acct-x" }] });
			return;
		}
		if (request.url.pathname.startsWith("/oauth2/revoke")) {
			sendJson(response, 200, {});
			return;
		}
		sendJson(response, 404, { error: "not_found" });
	});
	t.after(() => oauthServer.close());

	const dir = mkdtempSync(join(tmpdir(), "pi-search-cf-multi-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "search.json");
	writeFileSync(
		configPath,
		`${JSON.stringify(
			{
				instances: [],
				cloudflareOAuth: {
					clientId: "cf-test-client",
					redirectUri: "https://browser-run.alxy.app/callback",
					authorizeUrl: `${oauthServer.base}/oauth2/auth`,
					tokenUrl: `${oauthServer.base}/oauth2/token`,
					scopes: "browser-rendering.write account-settings.read offline_access",
				},
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	const runtime = new SearchRuntime({
		configPath,
		env: {},
		oauthAccountsUrl: `${oauthServer.base}/accounts`,
		oauthRevokeUrl: `${oauthServer.base}/oauth2/revoke`,
	});

	// 1. 分别新建 cf-1 和 cf-2 并登录两个不同账号。
	const createTwo = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "cloudflare" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "cf-1" },
		{ kind: "select", value: PANEL_CHOICES.cfAuthOAuth },
		{ kind: "input", value: "code-1" },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "cloudflare" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "cf-2" },
		{ kind: "select", value: PANEL_CHOICES.cfAuthOAuth },
		{ kind: "input", value: "code-2" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(createTwo.ctx, { source: runtime });
	assert.equal(createTwo.remaining(), 0);
	assert.deepEqual(readdirSync(runtime.oauthDir).sort(), ["cf-1+acct-1.json", "cf-2+acct-2.json"]);
	assert.equal(runtime.snapshot().config.instances.find((item) => item.id === "cf-1")?.accountId, "acct-1");
	assert.equal(runtime.snapshot().config.instances.find((item) => item.id === "cf-2")?.accountId, "acct-2");
	assert.match(statusText(runtime), /cf-1 已登录（accountId acct-1）；cf-2 已登录（accountId acct-2）/);

	// 2. 不传实例名执行 /search login cloudflare 时弹出实例选择；显式指定 cf-1 可单独重登并切换账号。
	const cmd = createSearchCommand(runtime);
	const pickUi = fakeContext([
		{ kind: "select", value: undefined },
	]);
	await cmd.handler("login cloudflare", pickUi.ctx);
	assert.equal(pickUi.menus[0]?.includes("cf-1（已登录：acct-1）"), true);
	assert.equal(pickUi.menus[0]?.includes("cf-2（已登录：acct-2）"), true);

	const reloginUi = fakeContext([{ kind: "input", value: "code-3" }]);
	await cmd.handler("login cloudflare cf-1", reloginUi.ctx);
	assert.deepEqual(readdirSync(runtime.oauthDir).sort(), ["cf-1+acct-3.json", "cf-2+acct-2.json"]);
	assert.equal(runtime.snapshot().config.instances.find((item) => item.id === "cf-1")?.accountId, "acct-3");
	assert.equal(runtime.snapshot().config.instances.find((item) => item.id === "cf-2")?.accountId, "acct-2");

	// 3. 单独退出 cf-1 不影响 cf-2；非法实例名给出警告不抛异常；面板删除 cf-2 时连带清理 cf-2 的令牌文件。
	const invalidLogoutUi = fakeContext([]);
	await cmd.handler("logout cloudflare ../bad", invalidLogoutUi.ctx);
	assert.match(invalidLogoutUi.notices.at(-1)?.message ?? "", /实例不存在/);

	const logoutUi = fakeContext([]);
	await cmd.handler("logout cloudflare cf-1", logoutUi.ctx);
	assert.deepEqual(readdirSync(runtime.oauthDir), ["cf-2+acct-2.json"]);
	assert.equal(runtime.oauthToken("cf-1"), undefined);
	assert.equal(runtime.oauthToken("cf-2")?.account_id, "acct-2");

	const h: Harness = { dir, configPath, runtime };
	const removeCf2 = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: labelOf(h, "cf-2") },
		{ kind: "select", value: PANEL_CHOICES.remove },
		{ kind: "confirm", value: true },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(removeCf2.ctx, { source: runtime });
	assert.equal(removeCf2.remaining(), 0);
	assert.deepEqual(readdirSync(runtime.oauthDir), []);
});

test("留空实例名自动生成随机后缀，xai proxy 支持多密钥、模型配置与 baseUrl 层级说明", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-xai-ui-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "search.json");
	writeFileSync(configPath, '{ "instances": [] }\n', "utf8");
	const runtime = new SearchRuntime({ configPath, env: {} });

	const createFake = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "xai" },
		{ kind: "select", value: "proxy" },
		{ kind: "input", value: "" },
		{ kind: "input", value: "sk-xai-first-1111" },
		{ kind: "select", value: PANEL_CHOICES.keysAddMore },
		{ kind: "input", value: "sk-xai-second-2222" },
		{ kind: "select", value: PANEL_CHOICES.keysDone },
		{ kind: "input", value: "grok-4.7-fast" },
		{ kind: "input", value: "https://xai-proxy.example.com/v1" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(createFake.ctx, { source: runtime });

	assert.equal(createFake.remaining(), 0);
	const baseCall = createFake.calls.find((call) => call.startsWith("input:baseUrl"));
	assert.ok(baseCall, `缺少 baseUrl 提示：${createFake.calls.join(" | ")}`);
	assert.match(baseCall, /不要包含 \/responses/);
	assert.match(baseCall, /\/v1 会自动处理/);

	const created = runtime.snapshot().config.instances[0];
	assert.ok(created, "留空实例名不应中止新建");
	assert.match(created.id, /^xai-[0-9a-f]{4}$/);
	assert.deepEqual(created.keys, ["sk-xai-first-1111", "sk-xai-second-2222"]);
	assert.equal(created.model, "grok-4.7-fast");
	assert.equal(created.baseUrl, "https://xai-proxy.example.com");

	// 编辑页可修改 xAI 模型，也可在凭据管理中追加与逐条移除密钥且全程打码。
	const h: Harness = { dir, configPath, runtime };
	const editModel = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: labelOf(h, created.id) },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.model },
		{ kind: "input", value: "" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(editModel.ctx, { source: runtime });
	assert.equal(editModel.remaining(), 0);
	assert.equal(runtime.snapshot().config.instances[0]?.model, undefined);

	const editKeys = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: labelOf(h, created.id) },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.keys },
		{ kind: "select", value: PANEL_CHOICES.keyAdd },
		{ kind: "input", value: "sk-xai-third-3333" },
		{ kind: "select", value: PANEL_CHOICES.keyRemove },
		{ kind: "select", value: `#2 ${maskedKey("sk-xai-second-2222")}` },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(editKeys.ctx, { source: runtime });
	assert.equal(editKeys.remaining(), 0);
	assert.deepEqual(runtime.snapshot().config.instances[0]?.keys, ["sk-xai-first-1111", "sk-xai-third-3333"]);
	assert.doesNotMatch(editKeys.menus.flat().join("\n"), /second-2222|first-1111|third-3333/);
	assert.doesNotMatch(editKeys.notices.map((n) => n.message).join("\n"), /second-2222|first-1111|third-3333/);
});

test("首次无配置文件时面板直接显示 anysearch 兜底，移除后不再兜底", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-default-anysearch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "search.json");
	const runtime = new SearchRuntime({ configPath, env: {} });

	const h: Harness = { dir, configPath, runtime };
	const defaultRow = labelOf(h, "anysearch");
	assert.match(defaultRow, /anysearch · anysearch · sdk · 已配置/);

	const removeFake = fakeContext([
		{ kind: "select", value: providersMenuOf(runtime) },
		{ kind: "select", value: defaultRow },
		{ kind: "select", value: PANEL_CHOICES.remove },
		{ kind: "confirm", value: true },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(removeFake.ctx, { source: runtime });
	assert.equal(removeFake.remaining(), 0);

	const after = runtime.snapshot().config;
	assert.deepEqual(after.instances, []);
	assert.deepEqual(after.searchChain, []);
	assert.deepEqual(after.fetchChain, []);
});

test("cloudflare 连通性测试走抓取 https://example.com/，面板与 /search test 行为一致", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, { success: true, result: "# Example Domain\n\nThis domain is for use in examples." }),
	);
	t.after(() => server.close());

	const h = harness([
		{
			id: "cf-main",
			preset: "cloudflare",
			mode: "sdk",
			baseUrl: server.base,
			keys: ["cf-test-token"],
			accountId: "acct-99",
		},
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	// 1. 面板点击测试连接。
	const uiFake = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "cf-main") },
		{ kind: "select", value: PANEL_CHOICES.test },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(uiFake.ctx, { source: h.runtime });
	assert.equal(uiFake.remaining(), 0);
	assert.equal(server.requests.length, 1);
	assert.equal(server.requests[0]?.url.pathname, "/v4/accounts/acct-99/browser-rendering/markdown");
	assert.deepEqual(JSON.parse(server.requests[0]?.body ?? "{}"), { url: "https://example.com/" });
	assert.match(uiFake.notices.at(-1)?.message ?? "", /连接正常：cf-main（cloudflare）/);
	assert.match(uiFake.notices.at(-1)?.message ?? "", /抓取 https:\/\/example\.com\//);

	// 2. /search test cf-main 以及无参 /search test（仅有 cloudflare 抓取链时）同样走抓取。
	const cmdNotices: { message: string; type?: string }[] = [];
	const cmdCtx = {
		mode: "tui",
		hasUI: true,
		ui: { notify: (message: string, type?: string) => cmdNotices.push({ message, type }) },
	} as unknown as ExtensionCommandContext;
	const cmd = createSearchCommand(h.runtime);

	await cmd.handler("test cf-main", cmdCtx);
	assert.equal(server.requests.length, 2);
	assert.equal(server.requests[1]?.url.pathname, "/v4/accounts/acct-99/browser-rendering/markdown");
	assert.match(cmdNotices.at(-1)?.message ?? "", /抓取 https:\/\/example\.com\//);

	await cmd.handler("test", cmdCtx);
	assert.equal(server.requests.length, 3);
	assert.equal(server.requests[2]?.url.pathname, "/v4/accounts/acct-99/browser-rendering/markdown");
	assert.match(cmdNotices.at(-1)?.message ?? "", /抓取 https:\/\/example\.com\//);
});

test("面板与 /search status 显示单密钥调用限额，并支持修改限额、自定义周期、校准用量与关闭/恢复默认", async (t) => {
	const h = harness([
		{
			id: "tc",
			preset: "tencent",
			mode: "sdk",
			keys: ["sk-tc-first-1111"],
		},
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	// 1. 默认继承 2000 次/自然月，面板行与 /search status 均可见。
	assert.match(labelOf(h, "tc"), /额度 0\/2000（自然月）/);
	assert.match(statusText(h.runtime), /额度 0\/2000（自然月）/);

	// 2. 在面板里修改限额为 100、周期改为 7d，并校准已用次数为 100（立刻显示已满），再清零。
	const editFake = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "tc") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.keyQuota },
		{ kind: "select", value: PANEL_CHOICES.quotaLimit },
		{ kind: "input", value: "100" },
		{ kind: "select", value: PANEL_CHOICES.quotaPeriod },
		{ kind: "input", value: "7d" },
		{ kind: "select", value: PANEL_CHOICES.quotaUsage },
		{ kind: "select", value: `#1 ${maskedKey("sk-tc-first-1111")} · 已用 0/100（剩余 100）` },
		{ kind: "select", value: PANEL_CHOICES.quotaCalibrateKey },
		{ kind: "input", value: "100" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(editFake.ctx, { source: h.runtime });
	assert.equal(editFake.remaining(), 0);
	assert.deepEqual(h.runtime.snapshot().config.instances[0]?.keyQuota, { limit: 100, period: "7d" });
	assert.match(labelOf(h, "tc"), /额度已满 100\/100（7天）/);

	// 3. 清零用量、关闭默认限额（写 keyQuota: false），再恢复默认限额（2000/自然月）。
	const resetSnap = h.runtime.usage.snapshotOne("tencent", "sk-tc-first-1111", { limit: 100, period: "7d" });
	assert.equal(resetSnap.used, 100);
	const toggleFake = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "tc") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.keyQuota },
		{ kind: "select", value: PANEL_CHOICES.quotaUsage },
		{ kind: "select", value: `#1 ${maskedKey("sk-tc-first-1111")} · 已用 100/100（剩余 0，重置 ${formatResetTime(resetSnap.windowEnd!)}）` },
		{ kind: "select", value: PANEL_CHOICES.quotaResetKey },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.quotaDisable },
		{ kind: "select", value: PANEL_CHOICES.quotaRestoreDefault },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(toggleFake.ctx, { source: h.runtime });
	assert.equal(toggleFake.remaining(), 0);
	assert.equal(h.runtime.usage.snapshotOne("tencent", "sk-tc-first-1111", { limit: 2000, period: "month" }).used, 0);
	assert.deepEqual(h.runtime.snapshot().config.instances[0]?.keyQuota, { limit: 2000, period: "month" });
	assert.match(labelOf(h, "tc"), /额度 0\/2000（自然月）/);
});

test("主面板展示分类入口、搜索与抓取优先级可视化排序（抓取/上下移动/回车确认/Esc保存/Space开关/恢复默认）", async (t) => {
	const h = harness([
		{ id: "exa", preset: "exa", mode: "sdk", keys: ["exa-key"] },
		{ id: "tavily", preset: "tavily", mode: "sdk", keys: ["tv-key"] },
		{ id: "cf", preset: "cloudflare", mode: "sdk", keys: ["cf-key"], accountId: "acct-1" },
		{ id: "tc", preset: "tencent", mode: "sdk", keys: ["tc-key"] },
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	// 实例摘要行与主面板均展示搜索/抓取优先级位次。
	assert.match(labelOf(h, "exa"), /搜#1 抓#1/);
	assert.match(labelOf(h, "cf"), /搜:未参与 抓#2/);
	assert.match(labelOf(h, "tc"), /搜#2/);
	assert.doesNotMatch(labelOf(h, "tc"), /抓#/);
	const initialMain = mainMenuLabels(h.runtime.snapshot().config);
	assert.match(initialMain.providers, /共 4 个，可用 4 个/);
	assert.match(initialMain.searchPriority, /exa → tc → tavily/);
	assert.match(initialMain.fetchPriority, /exa → cf → tavily/);

	// 1. 使用 custom TUI 对话框调整搜索优先级：把 tavily 移到首位，并用 Space 启用 cf，再 Esc 保存。
	const fakeTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
	const fakeKb = { matches: () => false };
	const customRuns: string[][] = [];
	const scripts: string[][] = [
		// 搜索优先级：初始 [exa, tc, tavily, cf(未参与)]
		// 下移到 tavily (↓ ↓) → Enter 抓取 → 上移到首位 (↑ ↑) → Enter 确认 → 下移到 cf (↓ ↓ ↓) → Space 启用 → Esc 保存
		["\x1b[B", "\x1b[B", "\r", "\x1b[A", "\x1b[A", "\r", "\x1b[B", "\x1b[B", "\x1b[B", " ", "\x1b"],
		// 抓取优先级：初始 [exa, cf, tavily]（不含不支持抓取的 tc）
		// Enter 抓取 exa → 下移到末尾 (↓ ↓) → Enter 确认 → Esc 保存
		["\r", "\x1b[B", "\x1b[B", "\r", "\x1b"],
		// 再次打开搜索优先级：按 r 恢复默认 → Esc 保存
		["r", "\x1b"],
	];
	let selectQueue = [
		searchPriorityMenuOf(h.runtime),
		"", // 占位：在搜索链改完后再动态取最新标签
		"", // 占位：恢复默认
		PANEL_CHOICES.exit,
	];
	const notices: { message: string; type?: string }[] = [];
	let step = 0;
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			select: async () => {
				if (step === 1) selectQueue[1] = fetchPriorityMenuOf(h.runtime);
				if (step === 2) selectQueue[2] = searchPriorityMenuOf(h.runtime);
				return selectQueue[step++];
			},
			notify: (message: string, type?: string) => notices.push({ message, type }),
			custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
				const keys = scripts.shift()!;
				return new Promise((resolve) => {
					const dialog = factory({ requestRender() {} }, fakeTheme, fakeKb, (result) => resolve(result)) as ChainOrderDialog;
					customRuns.push(dialog.render(100));
					for (const key of keys) dialog.handleInput(key);
				});
			},
		},
	} as unknown as ExtensionCommandContext;

	await openSearchPanel(ctx, { source: h.runtime });

	// 第 2 次进入抓取优先级时，不应出现不支持抓取的 tc。
	assert.doesNotMatch(customRuns[1]!.join("\n"), /\btc\b/);
	// 抓取优先级已保存为 cf → tavily → exa；搜索优先级已恢复默认顺序（删除了 defaultChain）。
	assert.deepEqual(h.runtime.snapshot().config.fetchChain, ["cf", "tavily", "exa"]);
	assert.deepEqual(h.runtime.snapshot().config.searchChain, ["exa", "tc", "tavily"]);
	assert.equal(h.runtime.snapshot().config.file.defaultChain, undefined);
	assert.deepEqual(Array.from(h.runtime.snapshot().config.file.fetchChain as string[]), ["cf", "tavily", "exa"]);
	assert.ok(notices.some((n) => /已保存搜索优先级：tavily → exa → tc → cf/.test(n.message)));
	assert.ok(notices.some((n) => /已保存抓取优先级：cf → tavily → exa/.test(n.message)));
	assert.ok(notices.some((n) => /已恢复搜索优先级为默认顺序/.test(n.message)));

	// 2. 已存在显式 fetchChain 时通过面板新建可抓取实例，应自动追加到 fetchChain 末尾。
	const addFake = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: PANEL_CHOICES.create },
		{ kind: "select", value: "anysearch" },
		{ kind: "select", value: "sdk" },
		{ kind: "input", value: "anon" },
		{ kind: "input", value: "" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(addFake.ctx, { source: h.runtime });
	assert.deepEqual(h.runtime.snapshot().config.fetchChain, ["cf", "tavily", "exa", "anon"]);
});

test("全局配置与实例级策略（故障切换、冷却/不冷却、重试次数、超时）均可在面板编辑", async (t) => {
	const h = harness([
		{ id: "tavily", preset: "tavily", mode: "sdk", keys: ["tv-key"] },
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	// 1. 调整全局配置：最大尝试 5 次、全局不冷却（0）、全局重试 1 次、请求超时 35s、关闭超时自动切换。
	const g0 = globalSettingLabels(h.runtime.snapshot().config);
	const editGlobal = fakeContext([
		{ kind: "select", value: globalSettingsMenuOf(h.runtime) },
		{ kind: "select", value: g0.maxAttempts },
		{ kind: "input", value: "5" },
		{ kind: "select", value: g0.cooldownSeconds },
		{ kind: "input", value: "0" },
		{ kind: "select", value: g0.retrySameInstance },
		{ kind: "input", value: "1" },
		{ kind: "select", value: g0.timeoutMs },
		{ kind: "input", value: "35s" },
		{ kind: "select", value: g0.timeoutFailover },
		{ kind: "select", value: PANEL_CHOICES.disable },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(editGlobal.ctx, { source: h.runtime });
	assert.equal(editGlobal.remaining(), 0);

	const afterGlobal = h.runtime.snapshot().config;
	assert.equal(afterGlobal.failover.maxAttempts, 5);
	assert.equal(afterGlobal.failover.cooldownSeconds, 0);
	assert.equal(afterGlobal.failover.retrySameInstance, 1);
	assert.equal(afterGlobal.limits.timeoutMs, 35_000);
	assert.equal(afterGlobal.failover.on.includes("timeout"), false);
	assert.equal(afterGlobal.failover.stopOn.includes("timeout"), true);
	assert.equal(afterGlobal.instances[0]?.cooldownSeconds, 0);

	// 2. 调整单实例覆盖：关闭 failover、单独冷却 90s、单独重试 2 次、单独超时 45s、并发 8。
	const editInst = fakeContext([
		{ kind: "select", value: providersMenuOf(h.runtime) },
		{ kind: "select", value: labelOf(h, "tavily") },
		{ kind: "select", value: PANEL_CHOICES.edit },
		{ kind: "select", value: PANEL_CHOICES.instanceFailover },
		{ kind: "select", value: PANEL_CHOICES.disable },
		{ kind: "select", value: PANEL_CHOICES.instanceCooldown },
		{ kind: "input", value: "90" },
		{ kind: "select", value: PANEL_CHOICES.instanceRetry },
		{ kind: "input", value: "2" },
		{ kind: "select", value: PANEL_CHOICES.instanceTimeout },
		{ kind: "input", value: "45s" },
		{ kind: "select", value: PANEL_CHOICES.instanceConcurrency },
		{ kind: "input", value: "8" },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: PANEL_CHOICES.back },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(editInst.ctx, { source: h.runtime });
	assert.equal(editInst.remaining(), 0);

	const inst = h.runtime.snapshot().config.instances[0]!;
	assert.equal(inst.failover, false);
	assert.equal(inst.cooldownSeconds, 90);
	assert.equal(inst.retrySameInstance, 2);
	assert.equal(inst.timeoutMs, 45_000);
	assert.equal(inst.concurrency, 8);
	assert.match(labelOf(h, "tavily"), /不自动切换/);
	assert.match(labelOf(h, "tavily"), /重试 2 次/);
	assert.match(statusText(h.runtime), /策略：故障切换开启 · 最大尝试 5 次 · 默认冷却 不冷却 · 请求超时 35s/);
});

test("排序对话框支持抓取时 Esc 撤回、Ctrl+C 放弃退出，以及无 custom 时的列表降级排序", async (t) => {
	const h = harness([
		{ id: "exa", preset: "exa", mode: "sdk", keys: ["exa-key"] },
		{ id: "tavily", preset: "tavily", mode: "sdk", keys: ["tv-key"] },
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	// 1. 抓取 exa 下移后按 Esc 撤销本次移动，再按 Esc 退出（未改动不写 defaultChain）。
	const fakeTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
	const fakeKb = { matches: () => false };
	const scripts = [
		// Enter 抓取 exa → ↓ 下移 → Esc 撤销本次抓取 → Esc 退出不保存
		["\r", "\x1b[B", "\x1b", "\x1b"],
		// Enter 抓取 exa → ↓ 下移 → Enter 确认 → Ctrl+C 放弃修改退出
		["\r", "\x1b[B", "\r", "\x03"],
	];
	let idx = 0;
	const choices = [searchPriorityMenuOf(h.runtime), searchPriorityMenuOf(h.runtime), PANEL_CHOICES.exit];
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			select: async () => choices[idx++],
			notify: () => {},
			custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
				const keys = scripts.shift()!;
				return new Promise((resolve) => {
					const dialog = factory({ requestRender() {} }, fakeTheme, fakeKb, (result) => resolve(result)) as ChainOrderDialog;
					for (const key of keys) dialog.handleInput(key);
				});
			},
		},
	} as unknown as ExtensionCommandContext;

	await openSearchPanel(ctx, { source: h.runtime });
	assert.equal(h.runtime.snapshot().config.file.defaultChain, undefined);

	// 2. 无 custom 方法时自动回退到 select 排序流：取消（undefined）放弃修改，显式选保存才写入。
	const fallbackCancel = fakeContext([
		{ kind: "select", value: searchPriorityMenuOf(h.runtime) },
		{ kind: "select", value: "#2 · tavily（tavily · 已配置）" },
		{ kind: "select", value: PANEL_CHOICES.chainMoveUp },
		{ kind: "select", value: undefined },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(fallbackCancel.ctx, { source: h.runtime });
	assert.equal(fallbackCancel.remaining(), 0);
	assert.equal(h.runtime.snapshot().config.file.defaultChain, undefined);

	const fallback = fakeContext([
		{ kind: "select", value: searchPriorityMenuOf(h.runtime) },
		{ kind: "select", value: "#2 · tavily（tavily · 已配置）" },
		{ kind: "select", value: PANEL_CHOICES.chainMoveUp },
		{ kind: "select", value: PANEL_CHOICES.chainSave },
		{ kind: "select", value: undefined },
	]);
	await openSearchPanel(fallback.ctx, { source: h.runtime });
	assert.equal(fallback.remaining(), 0);
	assert.deepEqual(h.runtime.snapshot().config.searchChain, ["tavily", "exa"]);
});

test("凭据可视化管理支持指定按键删除（d/Del/Backspace）、Enter 抓取调序、a 添加、e 修改、c 清空与 Esc 保存/Ctrl+C 放弃", async (t) => {
	const h = harness([
		{
			id: "tv",
			preset: "tavily",
			mode: "sdk",
			keys: ["sk-first-1111", "sk-second-2222", "sk-third-3333"],
		},
	]);
	t.after(() => rmSync(h.dir, { recursive: true, force: true }));

	const fakeTheme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
	const fakeKb = { matches: () => false };
	const rendered: string[] = [];
	const inputQueue = ["sk-fourth-4444", "sk-edited-9999"];
	const customScripts = [
		// 第 1 次打开：↓ 移到第 2 个按 d 删除 → 按 Backspace 删除第 2 个(原 third) → 按 a 触发添加
		["\x1b[B", "d", "\x7f", "a"],
		// 添加完 sk-fourth-4444 回到列表（[first, fourth]，cursor=1）：Enter 抓取 fourth → ↑ 移到首位 → Enter 确认 → 按 e 修改首位
		["\r", "\x1b[A", "\r", "e"],
		// 修改完首位回到列表（[edited, first]）：按 Esc 保存退出
		["\x1b"],
		// 第 2 次打开：按 c 清空后按 Ctrl+C 放弃修改，原配置不应被改动
		["c", "\x03"],
	];
	const selectQueue = [
		providersMenuOf(h.runtime),
		labelOf(h, "tv"),
		PANEL_CHOICES.edit,
		PANEL_CHOICES.keys,
		PANEL_CHOICES.keys,
		PANEL_CHOICES.back,
		PANEL_CHOICES.back,
		PANEL_CHOICES.exit,
	];
	const notices: { message: string; type?: string }[] = [];
	let selectIdx = 0;
	const ctx = {
		mode: "tui",
		hasUI: true,
		ui: {
			select: async () => selectQueue[selectIdx++],
			input: async (_title: string, defaultVal?: string) => {
				// 字面量密钥不能回填进输入框默认值。
				assert.doesNotMatch(defaultVal ?? "", /sk-fourth-4444|sk-first-1111/);
				return inputQueue.shift();
			},
			notify: (message: string, type?: string) => notices.push({ message, type }),
			custom: async (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) => {
				const keys = customScripts.shift()!;
				return new Promise((resolve) => {
					const dialog = factory({ requestRender() {} }, fakeTheme, fakeKb, (result) => resolve(result)) as KeyManagerDialog;
					rendered.push(dialog.render(100).join("\n"));
					for (const key of keys) dialog.handleInput(key);
				});
			},
		},
	} as unknown as ExtensionCommandContext;

	await openSearchPanel(ctx, { source: h.runtime });

	assert.equal(customScripts.length, 0);
	assert.equal(inputQueue.length, 0);
	// 渲染内容与通知均已打码，不泄露完整明文密钥。
	const allOutput = [...rendered, ...notices.map((n) => n.message)].join("\n");
	assert.doesNotMatch(allOutput, /1111|2222|3333|4444|9999/);
	assert.match(rendered[0]!, /sk-f\*\*\*/);
	assert.match(rendered[0]!, /d\/Del 删除/);
	assert.match(labelOf(h, "tv"), /凭据 2 组/);
	assert.doesNotMatch(labelOf(h, "tv"), /sk-e\*\*\*|sk-f\*\*\*/);
	// 最终保留 [edited, first]，第 2 次 Ctrl+C 放弃清空未覆盖。
	assert.deepEqual(h.runtime.snapshot().config.instances[0]?.keys, ["sk-edited-9999", "sk-first-1111"]);
	assert.ok(notices.some((n) => /已保存 tv 的凭据（当前共 2 组）/.test(n.message)));
});
