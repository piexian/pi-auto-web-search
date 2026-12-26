import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ConfigStore, resolveConfig } from "../src/config.ts";
import { joinUrl } from "../src/base-url.ts";

const PRESET_IDS = [
	"tavily",
	"exa",
	"firecrawl",
	"deepseek",
	"xai",
	"cloudflare",
	"anysearch",
	"tencent",
] as const;

function instance(preset: string, id = preset, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id,
		preset,
		keys: preset === "anysearch" ? [] : ["test-key"],
		...extra,
	};
}

function allPresetInstances(): Record<string, unknown>[] {
	return PRESET_IDS.map((preset) => instance(preset, preset, preset === "cloudflare" ? { accountId: "acct" } : {}));
}

function tempPath(name = "search.json"): string {
	return join(mkdtempSync(join(tmpdir(), "pi-search-config-")), name);
}

test("默认搜索链与抓取链按供应商预设位置排序", () => {
	const loaded = resolveConfig({ instances: allPresetInstances() }, {});
	assert.deepEqual(loaded.searchChain, ["exa", "firecrawl", "anysearch", "tencent", "tavily", "deepseek", "xai"]);
	assert.deepEqual(loaded.fetchChain, ["exa", "cloudflare", "firecrawl", "anysearch", "tavily", "deepseek"]);
});

test("供应商默认不参与的链被跳过", () => {
	const loaded = resolveConfig({ instances: allPresetInstances() }, {});
	assert.ok(!loaded.searchChain.includes("cloudflare"));
	assert.ok(!loaded.fetchChain.includes("xai"));
	assert.ok(!loaded.fetchChain.includes("tencent"));
});

test("显式 defaultChain / fetchChain 完全覆盖默认顺序", () => {
	const loaded = resolveConfig(
		{ instances: allPresetInstances(), defaultChain: ["anysearch", "exa"], fetchChain: ["cloudflare"] },
		{},
	);
	assert.deepEqual(loaded.searchChain, ["anysearch", "exa"]);
	assert.deepEqual(loaded.fetchChain, ["cloudflare"]);
});

test("显式链引用不存在的实例时报错", () => {
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily")], defaultChain: ["tavily", "missing"] }, {}),
		/不存在的实例：missing/,
	);
});

test("未配置实例不进默认链，禁用实例同样排除", () => {
	const loaded = resolveConfig(
		{
			instances: [
				{ id: "tavily-main", preset: "tavily", keys: [] },
				{ id: "tavily-off", preset: "tavily", keys: ["test-key"], enabled: false },
				{ id: "anysearch", preset: "anysearch", keys: [] },
			],
		},
		{},
	);
	assert.equal(loaded.instances[0]?.status, "unconfigured");
	assert.deepEqual(loaded.searchChain, ["anysearch"]);
	assert.deepEqual(loaded.fetchChain, ["anysearch"]);

	const onlyUnconfigured = resolveConfig(
		{ instances: [{ id: "tavily-main", preset: "tavily", keys: [] }] },
		{},
	);
	assert.deepEqual(onlyUnconfigured.searchChain, []);
	assert.deepEqual(onlyUnconfigured.fetchChain, []);
});

test("显式链只保留已配置且已启用的实例", () => {
	const loaded = resolveConfig(
		{
			instances: [
				{ id: "exa", preset: "exa", keys: ["${EXA_KEY}"] },
				{ id: "tavily-main", preset: "tavily", keys: ["${TAVILY_KEY}"] },
				{ id: "firecrawl", preset: "firecrawl", keys: ["test-key"], enabled: false },
			],
			defaultChain: ["tavily-main", "exa", "firecrawl"],
			fetchChain: ["firecrawl", "tavily-main"],
		},
		{ EXA_KEY: "exa-test" },
	);
	assert.equal(loaded.instances[1]?.status, "unconfigured");
	assert.deepEqual(loaded.searchChain, ["exa"]);
	assert.deepEqual(loaded.fetchChain, []);
});

test("实例 priority 覆盖预设位置，同一供应商仍按配置顺序", () => {
	const loaded = resolveConfig(
		{
			instances: [
				instance("exa"),
				instance("tavily", "tavily-main"),
				instance("tavily", "tavily-pool", { priority: 5 }),
			],
		},
		{},
	);
	assert.deepEqual(loaded.searchChain, ["tavily-pool", "exa", "tavily-main"]);

	const same = resolveConfig(
		{
			instances: [
				instance("exa", "exa-b", { priority: 5 }),
				instance("exa", "exa-a", { priority: 5 }),
			],
		},
		{},
	);
	assert.deepEqual(same.searchChain, ["exa-b", "exa-a"]);
});

test("cloudflare 写 priority 后才进搜索链", () => {
	const loaded = resolveConfig(
		{ instances: [instance("exa"), instance("cloudflare", "cloudflare", { priority: 5, accountId: "acct" })] },
		{},
	);
	assert.deepEqual(loaded.searchChain, ["cloudflare", "exa"]);
});

test("零凭证可用性看有效 auth.type", () => {
	const loaded = resolveConfig(
		{
			instances: [
				{ id: "anysearch", preset: "anysearch", keys: [] },
				{ id: "tavily-main", preset: "tavily", keys: [] },
				{ id: "tavily-anonymous", preset: "tavily", auth: { type: "none" }, keys: [] },
			],
		},
		{},
	);
	assert.equal(loaded.instances[0]?.status, "ready");
	assert.equal(loaded.instances[1]?.status, "unconfigured");
	assert.equal(loaded.instances[2]?.status, "ready");
});

test("AnySearch 默认按凭证选择匿名或 Bearer，显式 auth 优先", () => {
	const anonymous = resolveConfig(
		{ instances: [{ id: "anonymous", preset: "anysearch", keys: [] }] },
		{},
	);
	assert.deepEqual(anonymous.instances[0]?.auth, { type: "none" });
	assert.equal(anonymous.instances[0]?.status, "ready");

	const keyed = resolveConfig(
		{ instances: [{ id: "keyed", preset: "anysearch", keys: ["${ANYSEARCH_KEY}"] }] },
		{ ANYSEARCH_KEY: "sk-anysearch" },
	);
	assert.deepEqual(keyed.instances[0]?.auth, { type: "bearer" });
	assert.equal(keyed.instances[0]?.status, "ready");

	const explicitNone = resolveConfig(
		{ instances: [{ id: "explicit-none", preset: "anysearch", auth: { type: "none" }, keys: ["${ANYSEARCH_KEY}"] }] },
		{ ANYSEARCH_KEY: "sk-anysearch" },
	);
	assert.deepEqual(explicitNone.instances[0]?.auth, { type: "none" });
	assert.equal(explicitNone.instances[0]?.status, "ready");

	const explicitBearer = resolveConfig(
		{ instances: [{ id: "explicit-bearer", preset: "anysearch", auth: { type: "bearer" }, keys: [] }] },
		{},
	);
	assert.equal(explicitBearer.instances[0]?.status, "unconfigured");
});

test("AnySearch auth 空对象无凭证按匿名，显式鉴权无凭证仍未配置", () => {
	const anonymous = resolveConfig(
		{ instances: [{ id: "empty-auth", preset: "anysearch", auth: {}, keys: [] }] },
		{},
	);
	assert.deepEqual(anonymous.instances[0]?.auth, { type: "none" });
	assert.equal(anonymous.instances[0]?.status, "ready");

	for (const type of ["bearer", "header", "query", "body"] as const) {
		const auth = type === "bearer" ? { type } : { type, name: "token" };
		const loaded = resolveConfig({ instances: [{ id: type, preset: "anysearch", auth, keys: [] }] }, {});
		assert.equal(loaded.instances[0]?.status, "unconfigured", type);
	}

	const keyed = resolveConfig(
		{ instances: [{ id: "keyed-empty-auth", preset: "anysearch", auth: {}, keys: ["${KEY}"] }] },
		{ KEY: "keyed" },
	);
	assert.deepEqual(keyed.instances[0]?.auth, { type: "bearer" });
	assert.equal(keyed.instances[0]?.status, "ready");
});

test("凭证变量缺失时标记未配置并列出变量名", () => {
	const loaded = resolveConfig(
		{ instances: [{ id: "tavily-main", preset: "tavily", keys: ["${TAVILY_API_KEY}"] }] },
		{},
	);
	assert.equal(loaded.instances[0]?.status, "unconfigured");
	assert.match(loaded.instances[0]?.warnings.join(" ") ?? "", /TAVILY_API_KEY/);

	const ready = resolveConfig(
		{ instances: [{ id: "tavily-main", preset: "tavily", keys: ["${TAVILY_API_KEY}"] }] },
		{ TAVILY_API_KEY: "tvly-test" },
	);
	assert.equal(ready.instances[0]?.status, "ready");
});

test("tencent 使用服务 API KEY（Bearer）鉴权与 api.wsa.cloud.tencent.com 默认地址", () => {
	const loaded = resolveConfig(
		{
			instances: [
				{
					id: "tc",
					preset: "tencent",
					keys: ["${TENCENTCLOUD_WSA_APIKEY}"],
				},
			],
		},
		{ TENCENTCLOUD_WSA_APIKEY: "sk-wsa-1" },
	);
	const tc = loaded.instances[0];
	assert.equal(tc?.status, "ready");
	assert.equal(tc?.baseUrl, "https://api.wsa.cloud.tencent.com");
	assert.deepEqual(tc?.auth, { type: "bearer" });
	assert.equal(tc?.paths.search, "/SearchPro");

	const missing = resolveConfig(
		{ instances: [{ id: "tc", preset: "tencent", keys: ["${TENCENTCLOUD_WSA_APIKEY}"] }] },
		{},
	);
	assert.equal(missing.instances[0]?.status, "unconfigured");
	assert.match(missing.instances[0]?.warnings.join(" ") ?? "", /TENCENTCLOUD_WSA_APIKEY/);
});

test("pool 多凭据给出警告并只取第一个", () => {
	const loaded = resolveConfig(
		{
			instances: [
				{
					id: "tavily-pool",
					preset: "tavily",
					mode: "pool",
					baseUrl: "https://tavily.example.com",
					keys: ["first", "second"],
				},
			],
		},
		{},
	);
	assert.deepEqual(loaded.instances[0]?.keys, ["first"]);
	assert.match(loaded.instances[0]?.warnings.join(" ") ?? "", /pool/);
});

test("校验 id 重复、未知 preset、未知 mode、pool 缺 baseUrl", () => {
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "same"), instance("exa", "same")] }, {}),
		/id 重复：same/,
	);
	assert.throws(
		() => resolveConfig({ instances: [{ id: "x", preset: "brave", keys: ["k"] }] }, {}),
		/未知供应商预设：brave/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "x", { mode: "grpc" })] }, {}),
		/未知模式：grpc/,
	);
	assert.throws(
		() => resolveConfig({ instances: [{ id: "p", preset: "tavily", mode: "pool", keys: ["k"] }] }, {}),
		/baseUrl 在 pool 模式下必填/,
	);
});

test("maxAttempts 与两条有效链长度无关，凭证缺失或实例禁用不改写策略", () => {
	const file = { instances: [instance("tavily", "main", { keys: ["${TEST_KEY}"] })], failover: { maxAttempts: 9 } };
	for (const env of [{ TEST_KEY: "test-key" }, {}]) {
		const loaded = resolveConfig(file, env);
		assert.equal(loaded.failover.maxAttempts, 9);
		const chain = env.TEST_KEY ? ["main"] : [];
		assert.deepEqual(loaded.searchChain, chain);
		assert.deepEqual(loaded.fetchChain, chain);
	}
	for (const instances of [[], [instance("tavily", "off", { enabled: false })]]) {
		const loaded = resolveConfig({ instances, failover: file.failover }, {});
		assert.equal(loaded.failover.maxAttempts, 9);
		assert.deepEqual(loaded.searchChain, []);
		assert.deepEqual(loaded.fetchChain, []);
	}
	assert.equal(resolveConfig({ instances: [] }, {}).failover.maxAttempts, undefined);
	for (const maxAttempts of [0, -1, 1.5, "3", null]) {
		assert.throws(() => resolveConfig({ instances: [], failover: { maxAttempts } }, {}), /failover\.maxAttempts/);
	}
});

test("全局冷却时长、实例级覆盖、单边 stopOn/on 与能力边界校验", () => {
	const defaults = resolveConfig({ instances: [instance("tavily")] }, {});
	assert.equal(defaults.failover.cooldownSeconds, 600);
	assert.equal(defaults.instances[0]?.cooldownSeconds, 600);
	assert.ok(defaults.failover.on.includes("timeout"));
	assert.ok(defaults.failover.on.includes("invalidRequest"));
	assert.deepEqual(defaults.failover.stopOn, ["aborted"]);

	const disabledGlobal = resolveConfig(
		{
			instances: [
				instance("tavily", "inherit"),
				instance("exa", "custom", { cooldownSeconds: 120, retrySameInstance: 2, timeoutMs: 35_000 }),
			],
			failover: { cooldownSeconds: 0, stopOn: ["timeout", "aborted"] },
		},
		{},
	);
	assert.equal(disabledGlobal.failover.cooldownSeconds, 0);
	assert.equal(disabledGlobal.instances[0]?.cooldownSeconds, 0);
	assert.equal(disabledGlobal.instances[1]?.cooldownSeconds, 120);
	assert.equal(disabledGlobal.instances[1]?.retrySameInstance, 2);
	assert.equal(disabledGlobal.instances[1]?.timeoutMs, 35_000);
	assert.equal(disabledGlobal.failover.on.includes("timeout"), false);
	assert.equal(disabledGlobal.failover.stopOn.includes("timeout"), true);

	// 无抓取能力的供应商即使写了 priority 也不进入 fetchChain。
	const noFetch = resolveConfig(
		{ instances: [instance("tencent", "tc", { priority: 1 }), instance("xai", "xai", { priority: 2 })] },
		{},
	);
	assert.deepEqual(noFetch.searchChain, ["tc", "xai"]);
	assert.deepEqual(noFetch.fetchChain, []);

	assert.throws(
		() => resolveConfig({ instances: [], failover: { cooldownSeconds: 86_401 } }, {}),
		/failover\.cooldownSeconds/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "x", { retrySameInstance: -1 })] }, {}),
		/retrySameInstance/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "x", { timeoutMs: 0 })] }, {}),
		/timeoutMs/,
	);
});

test("数值越界与未知错误类报错", () => {
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "x", { priority: 1000 })] }, {}),
		/priority/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "x", { concurrency: 0 })] }, {}),
		/concurrency/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "x", { cooldownSeconds: 86_401 })] }, {}),
		/cooldownSeconds/,
	);
	assert.throws(() => resolveConfig({ instances: [], limits: { maxResults: 21 } }, {}), /maxResults/);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily")], failover: { on: ["auth", "strange"] } }, {}),
		/未知错误类：strange/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily")], failover: { on: ["auth"], stopOn: ["auth"] } }, {}),
		/不能重叠/,
	);
});

test("baseUrl 规范化后拼接，Cloudflare 保留 /client/v4", () => {
	const firecrawl = resolveConfig(
		{ instances: [instance("firecrawl", "firecrawl-main", { baseUrl: "https://api.firecrawl.dev/v2/" })] },
		{},
	);
	const fc = firecrawl.instances[0];
	assert.equal(fc?.baseUrl, "https://api.firecrawl.dev");
	assert.equal(joinUrl(fc?.baseUrl ?? "", fc?.paths.search ?? ""), "https://api.firecrawl.dev/v2/search");

	const custom = resolveConfig(
		{ instances: [instance("cloudflare", "cloudflare", { baseUrl: "https://api.cloudflare.com/client/v4" })] },
		{},
	).instances[0];
	assert.equal(custom?.baseUrl, "https://api.cloudflare.com/client");
	assert.equal(
		joinUrl(custom?.baseUrl ?? "", custom?.paths.search ?? ""),
		"https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/websearch/",
	);

	const presetDefault = resolveConfig({ instances: [instance("cloudflare")] }, {}).instances[0];
	assert.equal(
		joinUrl(presetDefault?.baseUrl ?? "", presetDefault?.paths.search ?? ""),
		"https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/websearch/",
	);
});

test("带凭证的远程 HTTP 被拒绝，本机 HTTP 与匿名实例保持兼容", () => {
	for (const preset of ["tavily", "exa", "firecrawl", "deepseek", "xai", "cloudflare", "tencent"] as const) {
		assert.throws(
			() => resolveConfig({ instances: [instance(preset, preset, { baseUrl: "http://api.example.test", keys: ["secret-key"] })] }, {}),
			(error: unknown) => error instanceof Error
				&& /HTTPS|远程 HTTP|localhost/.test(error.message)
				&& !error.message.includes("secret-key"),
		);
	}

	for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
		const loaded = resolveConfig({ instances: [instance("tavily", "local", { baseUrl, keys: ["secret-key"] })] }, {});
		assert.equal(loaded.instances[0]?.status, "ready", baseUrl);
	}

	const anonymous = resolveConfig(
		{ instances: [{ id: "anonymous-http", preset: "anysearch", baseUrl: "http://api.example.test", keys: [] }] },
		{},
	);
	assert.equal(anonymous.instances[0]?.status, "ready");
});

test("Cloudflare 默认端点缺少 accountId 时未就绪，两条有效链均排除该实例", () => {
	const loaded = resolveConfig({ instances: [instance("cloudflare")], defaultChain: ["cloudflare"] }, {});
	assert.equal(loaded.instances[0]?.status, "unconfigured");
	assert.match(loaded.instances[0]?.warnings.join("；") ?? "", /缺少 accountId/);
	assert.deepEqual(loaded.searchChain, []);
	assert.deepEqual(loaded.fetchChain, []);
});

test("userAgent 空字符串保留，表示不发送该头", () => {
	const loaded = resolveConfig(
		{ instances: [instance("tavily", "x", { userAgent: "" })], userAgent: "" },
		{},
	);
	assert.equal(loaded.instances[0]?.userAgent, "");
	assert.equal(loaded.userAgent, "");
});

test("xSearch 默认关闭，布尔值进入实例，非法类型报错", () => {
	const off = resolveConfig({ instances: [instance("xai")] }, {});
	assert.equal(off.instances[0]?.xSearch, false);

	const on = resolveConfig({ instances: [instance("xai", "xai", { xSearch: true })] }, {});
	assert.equal(on.instances[0]?.xSearch, true);

	assert.throws(
		() => resolveConfig({ instances: [instance("xai", "xai", { xSearch: "yes" })] }, {}),
		/xSearch 必须是布尔值/,
	);
});

test("tencent 默认按密钥每自然月限额 2000 次，支持自定义周期、覆盖或显式关闭", () => {
	const tcDefault = resolveConfig({ instances: [instance("tencent", "tc")] }, {}).instances[0];
	assert.deepEqual(tcDefault?.keyQuota, { limit: 2000, period: "month" });

	const tavilyDefault = resolveConfig({ instances: [instance("tavily", "tv")] }, {}).instances[0];
	assert.equal(tavilyDefault?.keyQuota, undefined);

	// 仅改 limit 或仅改 period 时继承预设默认值。
	const tcLimitOnly = resolveConfig(
		{ instances: [instance("tencent", "tc", { keyQuota: { limit: 5000 } })] },
		{},
	).instances[0];
	assert.deepEqual(tcLimitOnly?.keyQuota, { limit: 5000, period: "month" });

	const tcPeriodOnly = resolveConfig(
		{ instances: [instance("tencent", "tc", { keyQuota: { period: "7D" } })] },
		{},
	).instances[0];
	assert.deepEqual(tcPeriodOnly?.keyQuota, { limit: 2000, period: "7d" });

	// 显式 false / null 关闭默认限额。
	assert.equal(
		resolveConfig({ instances: [instance("tencent", "tc", { keyQuota: false })] }, {}).instances[0]?.keyQuota,
		undefined,
	);
	assert.equal(
		resolveConfig({ instances: [instance("tencent", "tc", { keyQuota: null })] }, {}).instances[0]?.keyQuota,
		undefined,
	);

	// 其他供应商同样支持 keyQuota，省略 period 默认自然月。
	const tvQuota = resolveConfig(
		{ instances: [instance("tavily", "tv", { keyQuota: { limit: 1000 } })] },
		{},
	).instances[0];
	assert.deepEqual(tvQuota?.keyQuota, { limit: 1000, period: "month" });

	// 非法 limit 或 period 报错。
	assert.throws(
		() => resolveConfig({ instances: [instance("tavily", "tv", { keyQuota: { period: "7d" } })] }, {}),
		/keyQuota\.limit/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tencent", "tc", { keyQuota: { limit: 0 } })] }, {}),
		/keyQuota\.limit/,
	);
	assert.throws(
		() => resolveConfig({ instances: [instance("tencent", "tc", { keyQuota: { limit: 100, period: "2m" } })] }, {}),
		/keyQuota\.period/,
	);
});

test("JSONC 注释在写入后保留", () => {
	const path = tempPath();
	writeFileSync(
		path,
		[
			"{",
			"  // 搜索实例",
			'  "instances": [',
			'    { "id": "tavily-main", "preset": "tavily", "keys": ["test-key"] } // 行尾注释',
			"  ],",
			'  "limits": { "maxResults": 20 }',
			"}",
			"",
		].join("\n"),
	);

	const store = new ConfigStore(path);
	const loaded = store.update((file) => {
		(file.limits as Record<string, unknown>).maxResults = 5;
	});
	assert.equal(loaded.limits.maxResults, 5);

	const raw = readFileSync(path, "utf8");
	assert.match(raw, /\/\/ 搜索实例/);
	assert.match(raw, /\/\/ 行尾注释/);
	assert.match(raw, /"maxResults": 5/);
});

test("ConfigStore.save 拒绝过期快照并保留手工 ConfigFile 兼容", () => {
	const path = tempPath();
	writeFileSync(path, JSON.stringify({ instances: [{ id: "anysearch", preset: "anysearch", keys: [] }], limits: { maxResults: 20 } }));
	const store = new ConfigStore(path);
	const loaded = store.load({});
	const concurrent = JSON.stringify({ instances: [{ id: "anysearch", preset: "anysearch", keys: [] }], limits: { maxResults: 10 } });
	writeFileSync(path, concurrent);

	assert.throws(
		() => store.save(loaded.file, {}),
		(error: unknown) => error instanceof Error
			&& error.message.includes(path)
			&& /过期|并发修改/.test(error.message),
	);
	assert.equal(readFileSync(path, "utf8"), concurrent);

	const updated = store.update((file) => {
		(file.limits as Record<string, unknown>).maxResults = 5;
	});
	(updated.file.limits as Record<string, unknown>).maxPages = 7;
	store.save(updated.file, {});
	assert.match(readFileSync(path, "utf8"), /maxPages/);

	store.save({ instances: [{ id: "anysearch", preset: "anysearch", keys: [] }] }, {});
	assert.doesNotMatch(readFileSync(path, "utf8"), /maxPages/);
});

test("解析失败时报错含文件路径且文件未被改动", () => {
	const path = tempPath();
	const broken = '{ "instances": [ }';
	writeFileSync(path, broken);

	const store = new ConfigStore(path);
	assert.throws(() => store.load(), (error: Error) => error.message.includes(path));
	assert.throws(() => store.update(() => {}), (error: Error) => error.message.includes(path));
	assert.equal(readFileSync(path, "utf8"), broken);
});

test("配置文件不存在时返回默认 anysearch 兜底，移除后不再兜底", () => {
	const path = tempPath("missing.json");
	const store = new ConfigStore(path);
	const initial = store.load({});
	assert.deepEqual(initial.instances.map((item) => item.id), ["anysearch"]);
	assert.equal(initial.instances[0]?.priority, 999);
	assert.deepEqual(initial.searchChain, ["anysearch"]);
	assert.deepEqual(initial.fetchChain, ["anysearch"]);
	assert.equal(initial.limits.maxResults, 20);
	assert.equal(initial.failover.maxAttempts, undefined);

	// 首次添加其他供应商时保留 anysearch 在链尾兜底。
	const withTavily = store.update((file) => {
		(file.instances as unknown[]).push({ id: "tavily", preset: "tavily", mode: "sdk", keys: ["test-key"] });
	}, {});
	assert.deepEqual(withTavily.searchChain, ["tavily", "anysearch"]);
	assert.deepEqual(withTavily.fetchChain, ["tavily", "anysearch"]);

	// 从配置移除 anysearch 后，后续加载不再隐式兜底。
	store.update((file) => {
		file.instances = (file.instances as { id?: string }[]).filter((item) => item.id !== "anysearch");
	}, {});
	const removed = store.load({});
	assert.deepEqual(removed.instances.map((item) => item.id), ["tavily"]);
	assert.deepEqual(removed.searchChain, ["tavily"]);
	assert.deepEqual(removed.fetchChain, ["tavily"]);

	// 全部删空后保持空链，不会再恢复 anysearch。
	store.update((file) => {
		file.instances = [];
	}, {});
	const empty = store.load({});
	assert.deepEqual(empty.instances, []);
	assert.deepEqual(empty.searchChain, []);
	assert.deepEqual(empty.fetchChain, []);
});

test("账号和凭据分别判定：缺少凭据不能部分就绪，已有令牌但缺账号只放行自定义端点", () => {
	const cf = instance("cloudflare", "cf", { keys: [], paths: { markdown: "/text" } });
	const noToken = resolveConfig({ instances: [cf] }, {});
	assert.equal(noToken.instances[0]?.status, "unconfigured");
	assert.deepEqual(noToken.fetchChain, []);
	const tokenWithoutAccount = resolveConfig({ instances: [cf] }, {}, { cloudflareOAuthTokens: { cf: {} } });
	assert.equal(tokenWithoutAccount.instances[0]?.status, "partial");
	assert.deepEqual(tokenWithoutAccount.instances[0]?.missingAccountFor, ["search", "html", "json", "links"]);
	assert.deepEqual(tokenWithoutAccount.fetchChain, ["cf"]);
});

test("cloudflare sdk 实例在无静态 key 时按实例独立的 OAuth 令牌判定就绪并回退 accountId", () => {
	const withoutOAuth = resolveConfig(
		{ instances: [{ id: "cf", preset: "cloudflare", mode: "sdk", keys: [] }] },
		{},
	);
	assert.equal(withoutOAuth.instances[0]?.status, "unconfigured");
	assert.equal(withoutOAuth.fetchChain.includes("cf"), false);
	assert.match(withoutOAuth.instances[0]?.warnings.join(" ") ?? "", /Cloudflare OAuth/);

	const withOAuth = resolveConfig(
		{
			instances: [
				{ id: "cf-a", preset: "cloudflare", mode: "sdk", keys: [] },
				{ id: "cf-b", preset: "cloudflare", mode: "sdk", keys: [] },
			],
		},
		{},
		{ cloudflareOAuthTokens: { "cf-a": { accountId: "acct-oauth-9" } } },
	);
	assert.equal(withOAuth.instances[0]?.status, "ready");
	assert.equal(withOAuth.instances[0]?.accountId, "acct-oauth-9");
	assert.equal(withOAuth.instances[1]?.status, "unconfigured");
	assert.equal(withOAuth.instances[1]?.accountId, undefined);
	assert.deepEqual(withOAuth.fetchChain, ["cf-a"]);
});
