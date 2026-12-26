import { randomBytes } from "node:crypto";
import type { ExtensionCommandContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, hyperlink, Input, isKeyRelease, Key, matchesKey, Spacer, Text, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { DEFAULT_XAI_MODEL } from "./adapters/xai.ts";
import {
	callableInstance,
	chainPosition,
	DEFAULT_FAILOVER,
	DEFAULT_LIMITS,
	instanceUnavailableReason,
	type ConfigFile,
	type ConfigStore,
	type ErrorClass,
	type InstanceMode,
	type LoadedConfig,
	type ResolveConfigOptions,
	type ResolvedInstance,
} from "./config.ts";
import {
	LEGACY_OAUTH_TARGET,
	parseAuthorizationCode,
	type LoginResult,
	type LogoutResult,
	type OAuthToken,
} from "./cloudflare-oauth.ts";
import { maskKey, type KeyState } from "./key-pool.ts";
import {
	formatInstanceQuotaSummary,
	formatQuotaPeriod,
	formatResetTime,
	parseQuotaPeriod,
	type UsageStore,
} from "./key-quota.ts";
import { isPresetId, PRESETS, type ChainKind, type PresetId } from "./presets.ts";
import { resolveSecret, secretVariables } from "./secrets.ts";

/** 面板用到的 Cloudflare OAuth 能力，由 CloudflareOAuth 实现。 */
export interface PanelOAuth {
	loadToken(): OAuthToken | undefined;
	clearToken(): void;
	beginLogin(): { authorizeUrl: string; state: string; expiresAt: number };
	completeLogin(code: string, state: string): Promise<LoginResult>;
	logout(): Promise<LogoutResult>;
}

/** 面板用到的服务能力，由 SearchService 实现。 */
export interface PanelService {
	search(request: { query: string; limit?: number; instance?: string }): Promise<{
		instance: string;
		providerUsed: string;
		degraded: boolean;
		results: readonly { title: string; url: string }[];
	}>;
	extract(request: { url: string; instance?: string }): Promise<{
		url: string;
		title?: string;
		content: string;
		instance: string;
		providerUsed: string;
		degraded: boolean;
	}>;
	poolState(instanceId: string): KeyState[];
	cooldownSecondsLeft?(instanceId: string): number;
}

/** 面板用到的运行期状态，由 SearchRuntime 实现。 */
export interface PanelSource {
	readonly configPath: string;
	readonly env: NodeJS.ProcessEnv;
	readonly store: ConfigStore;
	readonly usage?: UsageStore;
	snapshot(): { config: LoadedConfig; service: PanelService };
	/** 配置写入后丢弃缓存，让下一次 snapshot 重新解析。 */
	reload(): void;
	recordFailure(instance: string, message: string): void;
	readonly lastSuccess?: string;
	recordSuccess(instance: string): void;
	lastFailure(instance: string): string | undefined;
	oauthToken?(instanceId: string): OAuthToken | undefined;
	oauthTokens?(): Record<string, OAuthToken>;
	legacyToken?(): OAuthToken | undefined;
	logoutLegacy?(): Promise<LogoutResult>;
	cloudflareOAuth?(instanceId: string, config?: LoadedConfig): PanelOAuth;
	resolveOptions?(): ResolveConfigOptions;
}

export interface PanelOptions {
	source: PanelSource;
	env?: NodeJS.ProcessEnv;
	/** 失败翻译，由调用方注入，避免面板与工具层互相依赖。 */
	failureText?: (error: unknown, configPath: string) => string;
}

/** 面板行的固定文案，集中一处便于测试引用的同时保持改词只改一处。 */
export const PANEL_CHOICES = {
	providers: "供应商",
	searchPriority: "搜索优先级",
	fetchPriority: "抓取优先级",
	globalSettings: "全局配置",
	create: "＋ 新建实例",
	exit: "退出",
	edit: "编辑",
	test: "测试连接",
	remove: "删除",
	back: "返回",
	keys: "管理凭据",
	keyAdd: "＋ 添加凭据",
	keyRemove: "－ 移除凭据",
	keyReplace: "替换全部凭据",
	keyReplacePool: "替换网关凭据",
	keyClear: "清空全部凭据",
	keysDone: "完成，继续下一步",
	keysAddMore: "＋ 继续添加下一组凭据",
	keyQuota: "调用限额（按密钥）",
	quotaLimit: "修改单密钥限额次数",
	quotaPeriod: "修改重置周期",
	quotaUsage: "查看各密钥用量与校准",
	quotaDisable: "关闭单密钥限额",
	quotaRestoreDefault: "恢复默认限额",
	quotaResetKey: "清零当前周期已用次数",
	quotaCalibrateKey: "手动设置已用次数",
	model: "修改模型（model）",
	baseUrl: "修改 baseUrl",
	accountId: "修改 accountId",
	xSearch: "x_search 开关",
	xSearchOn: "开启",
	xSearchOff: "关闭",
	instanceFailover: "故障切换开关",
	instanceCooldown: "实例冷却时长",
	instanceRetry: "同实例重试次数",
	instanceTimeout: "实例请求超时",
	instanceConcurrency: "并发上限",
	enabled: "启用或禁用",
	enable: "启用",
	disable: "禁用",
	globalReset: "恢复默认全局配置",
	chainMoveUp: "上移一位",
	chainMoveDown: "下移一位",
	chainToggle: "切换参与状态",
	chainRestoreDefault: "恢复默认顺序",
	chainSave: "保存并返回",
	cfAuthOAuth: "Cloudflare OAuth 浏览器授权登录（推荐，自动回填 Account ID）",
	cfAuthApiToken: "手动填写 API Token",
	cfOAuthLogin: "Cloudflare OAuth 登录",
	cfOAuthRelogin: "重新登录 Cloudflare OAuth",
	cfOAuthLogout: "退出 Cloudflare OAuth",
} as const;

const PANEL_TITLE = "搜索设置";

const TEST_QUERY = "pi coding agent";

const TEST_FETCH_URL = "https://example.com/";

const MODES: readonly InstanceMode[] = ["sdk", "pool", "proxy"];

/** 新建实例时凭证输入框的占位提示，只给变量名，不预填真实值。 */
const KEY_PLACEHOLDER: Readonly<Record<PresetId, string>> = {
	tavily: "${TAVILY_API_KEY}",
	exa: "${EXA_API_KEY}",
	firecrawl: "${FIRECRAWL_API_KEY}",
	deepseek: "${DEEPSEEK_API_KEY}",
	kimi: "${MOONSHOT_API_KEY}",
	xai: "${XAI_API_KEY}",
	cloudflare: "${CF_API_TOKEN}",
	anysearch: "anysearch 可匿名，留空即可",
	zhipu: "${ZHIPU_API_KEY}",
	tencent: "${TENCENTCLOUD_WSA_APIKEY}",
	baidu: "${BAIDU_API_KEY}",
};

/** 面板里显示的一行。 */
export interface InstanceRow {
	id: string;
	/** 一行摘要，凭据只展示数量。 */
	label: string;
}

interface Deps {
	source: PanelSource;
	env: NodeJS.ProcessEnv;
	failureText: (error: unknown, configPath: string) => string;
}

type PanelState =
	| { ok: true; config: LoadedConfig; service: PanelService }
	| { ok: false; error: string };

type WriteResult = { ok: true; config: LoadedConfig } | { ok: false; error: string };

/** 凭证展示：变量引用只显示变量名，字面量只留前四位。 */
export function maskedKey(key: string): string {
	return secretVariables(key).length > 0 ? key : maskKey(key);
}

/** 面板列表：每个实例一行，带状态、搜索/抓取位次、凭据数量、冷却与上次错误。 */
export function instanceRows(
	source: PanelSource,
	config: LoadedConfig,
	service?: PanelService,
): InstanceRow[] {
	return config.instances.map((instance) => ({
		id: instance.id,
		label: rowLabel(source, instance, config, service),
	}));
}

/** 格式化超时时长：整秒优先写成 Ns，其余写成 Nms。 */
export function formatTimeoutLabel(timeoutMs: number): string {
	return timeoutMs % 1_000 === 0 ? `${timeoutMs / 1_000}s` : `${timeoutMs}ms`;
}

/** 解析用户输入的超时时长，支持毫秒整数或带 s/ms 后缀的数值。 */
export function parseTimeoutMs(raw: string): number | undefined {
	const text = raw.trim().toLowerCase();
	if (!text) return undefined;
	const msMatch = /^(\d+)\s*ms$/.exec(text);
	if (msMatch) {
		const value = Number(msMatch[1]);
		return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
	}
	const secMatch = /^(\d+(?:\.\d+)?)\s*s$/.exec(text);
	if (secMatch) {
		const seconds = Number(secMatch[1]);
		if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
		const ms = Math.round(seconds * 1_000);
		return Number.isSafeInteger(ms) && ms >= 1 ? ms : undefined;
	}
	if (/^\d+$/.test(text)) {
		const value = Number(text);
		return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
	}
	return undefined;
}

/** 生成主面板的四个分类入口标签，供面板展示与测试定位。 */
export function mainMenuLabels(config: LoadedConfig): {
	providers: string;
	searchPriority: string;
	fetchPriority: string;
	globalSettings: string;
} {
	const total = config.instances.length;
	const ready = config.instances.filter(callableInstance).length;
	const searchChain = config.searchChain.join(" → ") || "空";
	const fetchChain = config.fetchChain.join(" → ") || "空";
	const failover = config.failover;
	const maxLabel = failover.maxAttempts === undefined ? "不限" : `${failover.maxAttempts}次`;
	const cooldownLabel = failover.cooldownSeconds === 0 ? "不冷却" : `${failover.cooldownSeconds}s`;
	const timeoutLabel = formatTimeoutLabel(config.limits.timeoutMs);
	return {
		providers: `${PANEL_CHOICES.providers}（共 ${total} 个，可用 ${ready} 个）`,
		searchPriority: `${PANEL_CHOICES.searchPriority}（${clip(searchChain, 48)}）`,
		fetchPriority: `${PANEL_CHOICES.fetchPriority}（${clip(fetchChain, 48)}）`,
		globalSettings: `${PANEL_CHOICES.globalSettings}（切换:${failover.enabled ? "开" : "关"} · 上限:${maxLabel} · 冷却:${cooldownLabel} · 超时:${timeoutLabel}）`,
	};
}

/** /search 无参数时打开主面板：供应商管理、搜索优先级、抓取优先级、全局配置。 */
export async function openSearchPanel(
	ctx: ExtensionCommandContext,
	options: PanelOptions,
): Promise<void> {
	const deps: Deps = {
		source: options.source,
		env: options.env ?? options.source.env,
		failureText: options.failureText ?? ((error) => messageOf(error)),
	};

	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}

		const labels = mainMenuLabels(loaded.config);
		const title = `${PANEL_TITLE}（${deps.source.configPath}）`;
		const choices = [
			labels.providers,
			labels.searchPriority,
			labels.fetchPriority,
			labels.globalSettings,
			PANEL_CHOICES.exit,
		];
		const choice = await ctx.ui.select(title, choices);
		if (choice === undefined || choice === PANEL_CHOICES.exit) return;

		if (choice === labels.providers) {
			await manageProviders(ctx, deps);
		} else if (choice === labels.searchPriority) {
			await editChainOrder(ctx, deps, "search");
		} else if (choice === labels.fetchPriority) {
			await editChainOrder(ctx, deps, "fetch");
		} else if (choice === labels.globalSettings) {
			await manageGlobalSettings(ctx, deps);
		}
	}
}

/** 供应商管理二级面板：列出全部实例并提供新建入口。 */
async function manageProviders(ctx: ExtensionCommandContext, deps: Deps): Promise<void> {
	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}

		const rows = instanceRows(deps.source, loaded.config, loaded.service);
		const title = `供应商管理（共 ${rows.length} 个）`;
		const choices = [...rows.map((row) => row.label), PANEL_CHOICES.create, PANEL_CHOICES.back];
		const choice = await ctx.ui.select(title, choices);
		if (choice === undefined || choice === PANEL_CHOICES.back) return;
		if (choice === PANEL_CHOICES.create) {
			await createInstance(ctx, deps);
			continue;
		}

		const row = rows.find((item) => item.label === choice);
		if (row) await manageInstance(ctx, deps, row.id);
	}
}

function instanceOAuthToken(source: PanelSource, instanceId: string, config?: LoadedConfig): OAuthToken | undefined {
	return source.oauthToken ? source.oauthToken(instanceId) : source.cloudflareOAuth?.(instanceId, config)?.loadToken();
}

export function instanceChainBadge(instance: ResolvedInstance, config: LoadedConfig): string | undefined {
	const badges: string[] = [];
	if (instance.preset.capabilities.search) {
		const index = config.searchChain.indexOf(instance.id);
		if (index >= 0) badges.push(`搜#${index + 1}`);
		else if (callableInstance(instance)) badges.push("搜:未参与");
	}
	if (instance.preset.capabilities.fetch) {
		const index = config.fetchChain.indexOf(instance.id);
		if (index >= 0) badges.push(`抓#${index + 1}`);
		else if (callableInstance(instance)) badges.push("抓:未参与");
	}
	return badges.length > 0 ? badges.join(" ") : undefined;
}

function rowLabel(
	source: PanelSource,
	instance: ResolvedInstance,
	config: LoadedConfig,
	service?: PanelService,
): string {
	const parts: string[] = [instance.id, instance.preset.id, instance.mode, stateOf(instance)];

	const badge = instanceChainBadge(instance, config);
	if (badge) parts.push(badge);

	if (instance.keys.length > 0) {
		parts.push(`凭据 ${instance.keys.length} 组`);
	} else if (instance.usesCloudflareOAuth && instanceOAuthToken(source, instance.id, config)) {
		parts.push("OAuth 已登录");
	}

	const quota = formatInstanceQuotaSummary(source.usage, instance, source.env);
	if (quota) parts.push(quota);

	const poolCooling = service?.poolState(instance.id).filter((state) => state.cooling) ?? [];
	const poolMax = poolCooling.length > 0 ? Math.max(...poolCooling.map((state) => state.cooldownSecondsLeft)) : 0;
	const cooldownLeft = Math.max(poolMax, service?.cooldownSecondsLeft?.(instance.id) ?? 0);
	if (cooldownLeft > 0) parts.push(`冷却中 ${cooldownLeft}s`);

	if (!instance.failover) parts.push("不自动切换");
	if (instance.cooldownSeconds === 0 && config.failover.cooldownSeconds > 0) parts.push("不冷却");
	if (instance.retrySameInstance !== undefined && instance.retrySameInstance > 0) {
		parts.push(`重试 ${instance.retrySameInstance} 次`);
	}

	if (source.lastSuccess === instance.id) parts.push("上次命中");
	const lastError = source.lastFailure(instance.id);
	if (lastError) parts.push(`上次错误 ${clip(lastError, 40)}`);

	return parts.join(" · ");
}

export function instanceStatusLabel(instance: ResolvedInstance): string {
	if (!instance.enabled) return "已禁用";
	if (instance.status === "partial") return "部分可用";
	return instance.status === "ready" ? "已配置" : "未配置";
}

function stateOf(instance: ResolvedInstance): string {
	const label = instanceStatusLabel(instance);
	const reason = instance.warnings.join("；");
	return instance.enabled && instance.status !== "ready" && reason ? `${label}（${reason}）` : label;
}

async function manageInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const loaded = loadPanel(deps.source);
	const instance = loaded.ok ? loaded.config.instances.find((item) => item.id === id) : undefined;
	const actions: string[] = [];
	if (instance?.usesCloudflareOAuth && deps.source.cloudflareOAuth) {
		const loggedIn = instanceOAuthToken(deps.source, id, loaded.ok ? loaded.config : undefined) !== undefined;
		actions.push(loggedIn ? PANEL_CHOICES.cfOAuthRelogin : PANEL_CHOICES.cfOAuthLogin);
		if (loggedIn) actions.push(PANEL_CHOICES.cfOAuthLogout);
	}
	actions.push(PANEL_CHOICES.edit, PANEL_CHOICES.test, PANEL_CHOICES.remove, PANEL_CHOICES.back);

	const action = await ctx.ui.select(`实例 ${id}`, actions);
	if (action === PANEL_CHOICES.cfOAuthLogin || action === PANEL_CHOICES.cfOAuthRelogin) {
		await runCloudflareLogin(ctx, deps, id);
	} else if (action === PANEL_CHOICES.cfOAuthLogout) {
		await runCloudflareLogout(ctx, deps, id);
	} else if (action === PANEL_CHOICES.edit) {
		await editInstance(ctx, deps, id);
	} else if (action === PANEL_CHOICES.test) {
		await testInstance(ctx, deps, id);
	} else if (action === PANEL_CHOICES.remove) {
		await removeInstance(ctx, deps, id);
	}
}

/** 三步新建：供应商 → 接入模式 → 凭据与相关字段。 */
async function createInstance(ctx: ExtensionCommandContext, deps: Deps): Promise<void> {
	const presetId = await choosePreset(ctx);
	if (presetId === undefined) return;

	const mode = await chooseMode(ctx);
	if (mode === undefined) return;

	const preset = PRESETS[presetId];
	const rawId = await ctx.ui.input(
		`实例名称（直接回车自动生成 ${presetId}-随机后缀；按 Esc 取消）`,
		"",
	);
	if (rawId === undefined) return;
	const id = rawId.trim() || randomInstanceId(presetId, instanceIds(deps.source));

	// Cloudflare sdk 模式支持浏览器 OAuth 登录，先让用户选认证方式，避免直接落进空白密钥输入框。
	let useCloudflareOAuth = false;
	if (presetId === "cloudflare" && mode === "sdk" && deps.source.cloudflareOAuth) {
		const authMethod = await ctx.ui.select("Cloudflare 认证方式", [
			PANEL_CHOICES.cfAuthOAuth,
			PANEL_CHOICES.cfAuthApiToken,
		]);
		if (authMethod === undefined) return;
		useCloudflareOAuth = authMethod === PANEL_CHOICES.cfAuthOAuth;
	}

	let keys: string[] = [];
	if (!useCloudflareOAuth) {
		const collected = await collectCredentials(ctx, presetId, mode);
		if (collected === undefined) return;
		keys = collected;
	}

	let model: string | undefined;
	if (presetId === "xai") {
		const rawModel = await ctx.ui.input(
			`xAI 模型名（留空使用默认 ${DEFAULT_XAI_MODEL}，例如 grok-4.7）`,
			DEFAULT_XAI_MODEL,
		);
		if (rawModel === undefined) return;
		model = rawModel.trim() || undefined;
	}

	let baseUrl: string | undefined;
	if (mode !== "sdk") {
		baseUrl = (await ctx.ui.input(baseUrlPrompt(presetId, "create", mode), preset.baseUrl))?.trim();
		if (!baseUrl) return;
	}

	let accountId: string | undefined;
	if (preset.requiresAccountId && !useCloudflareOAuth) {
		accountId = (await ctx.ui.input(
			"Cloudflare Account ID（支持 ${CF_ACCOUNT_ID}）",
			"${CF_ACCOUNT_ID}",
		))?.trim();
	}

	const draft: Record<string, unknown> = { id, preset: presetId, mode, keys };
	if (model) draft.model = model;
	if (baseUrl) draft.baseUrl = baseUrl;
	if (accountId) draft.accountId = accountId;

	const result = write(deps, (file) => {
		instanceList(file).push(draft);
		// 已配置显式链时，把新建的默认参与实例追加到对应链尾，避免新实例被静默排除。
		if (Array.isArray(file.defaultChain) && preset.defaultPriority.search !== undefined && !file.defaultChain.includes(id)) {
			file.defaultChain.push(id);
		}
		if (Array.isArray(file.fetchChain) && preset.defaultPriority.fetch !== undefined && !file.fetchChain.includes(id)) {
			file.fetchChain.push(id);
		}
	});
	if (!result.ok) {
		ctx.ui.notify(`未写入：${result.error}。原文件未改动。`, "error");
		return;
	}

	if (useCloudflareOAuth) {
		await runCloudflareLogin(ctx, deps, id);
		return;
	}

	const created = result.config.instances.find((instance) => instance.id === id);
	ctx.ui.notify(createdSummary(created), "info");
}

async function editInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}
		const instance = loaded.config.instances.find((item) => item.id === id);
		if (instance === undefined) return;
		const raw = findRawInstance(loaded.config.file, id);
		const globalFailover = loaded.config.failover;
		const globalTimeout = loaded.config.limits.timeoutMs;

		const keyCount = instance.keys.length > 0
			? `${instance.keys.length} 组`
			: instance.usesCloudflareOAuth
				? "OAuth"
				: "无";
		const cooldownText = raw?.cooldownSeconds === undefined
			? `继承全局(${globalFailover.cooldownSeconds === 0 ? "不冷却" : `${globalFailover.cooldownSeconds}s`})`
			: instance.cooldownSeconds === 0
				? "不冷却"
				: `${instance.cooldownSeconds}s`;
		const defaultRetry = instance.mode === "pool" ? 0 : globalFailover.retrySameInstance;
		const retryText = raw?.retrySameInstance === undefined
			? `继承全局(${defaultRetry}次)`
			: `${instance.retrySameInstance ?? 0}次`;
		const timeoutText = raw?.timeoutMs === undefined
			? `继承全局(${formatTimeoutLabel(globalTimeout)})`
			: formatTimeoutLabel(instance.timeoutMs ?? globalTimeout);

		const fields = [
			PANEL_CHOICES.keys,
			PANEL_CHOICES.keyQuota,
			PANEL_CHOICES.baseUrl,
			...(instance.preset.requiresAccountId ? [PANEL_CHOICES.accountId] : []),
			...(instance.preset.id === "xai" ? [PANEL_CHOICES.model, PANEL_CHOICES.xSearch] : []),
			PANEL_CHOICES.instanceFailover,
			PANEL_CHOICES.instanceCooldown,
			PANEL_CHOICES.instanceRetry,
			PANEL_CHOICES.instanceTimeout,
			PANEL_CHOICES.instanceConcurrency,
			PANEL_CHOICES.enabled,
			PANEL_CHOICES.back,
		];
		const title = `实例 ${id} · 凭据 ${keyCount} · 切换:${instance.failover ? "开" : "关"} · 冷却:${cooldownText} · 重试:${retryText} · 超时:${timeoutText} · 并发:${instance.concurrency}`;
		const field = await ctx.ui.select(title, fields);
		if (field === undefined || field === PANEL_CHOICES.back) return;

		if (field === PANEL_CHOICES.keys) {
			await manageKeys(ctx, deps, id);
			continue;
		}

		if (field === PANEL_CHOICES.keyQuota) {
			await manageKeyQuota(ctx, deps, id);
			continue;
		}

		if (field === PANEL_CHOICES.model) {
			const current = instance.model ?? `${DEFAULT_XAI_MODEL}（默认）`;
			const text = await ctx.ui.input(
				`xAI 模型名（当前：${current}；留空恢复默认 ${DEFAULT_XAI_MODEL}）`,
				instance.model ?? DEFAULT_XAI_MODEL,
			);
			if (text === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的模型`, (file) => {
				const target = rawInstance(file, id);
				const value = text.trim();
				if (value) target.model = value;
				else delete target.model;
			});
			continue;
		}

		if (field === PANEL_CHOICES.baseUrl) {
			const text = await ctx.ui.input(
				baseUrlPrompt(instance.preset.id, "edit", instance.mode, instance.baseUrl),
				instance.baseUrl,
			);
			if (text === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的 baseUrl`, (file) => {
				const target = rawInstance(file, id);
				const value = text.trim();
				if (value) target.baseUrl = value;
				else delete target.baseUrl;
			});
			continue;
		}

		if (field === PANEL_CHOICES.accountId) {
			const text = await ctx.ui.input("新 accountId（支持变量引用；留空表示未绑定账号）", instance.accountIdSetting ?? "");
			if (text === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的 accountId`, (file) => {
				const target = rawInstance(file, id);
				const value = text.trim();
				if (value) target.accountId = value;
				else delete target.accountId;
				delete target.oauthBackfilledAccountId;
			});
			continue;
		}

		if (field === PANEL_CHOICES.xSearch) {
			const current = instance.xSearch ? "开启" : "关闭";
			const choice = await ctx.ui.select(`实例 ${id} x_search 当前${current}`, [
				PANEL_CHOICES.xSearchOn,
				PANEL_CHOICES.xSearchOff,
			]);
			if (choice === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的 x_search 开关`, (file) => {
				rawInstance(file, id).xSearch = choice === PANEL_CHOICES.xSearchOn;
			});
			continue;
		}

		if (field === PANEL_CHOICES.instanceFailover) {
			const current = instance.failover ? "已开启" : "已关闭";
			const choice = await ctx.ui.select(`实例 ${id} 失败后自动切换下一个实例（当前：${current}）`, [
				PANEL_CHOICES.enable,
				PANEL_CHOICES.disable,
			]);
			if (choice === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的故障切换开关`, (file) => {
				rawInstance(file, id).failover = choice === PANEL_CHOICES.enable;
			});
			continue;
		}

		if (field === PANEL_CHOICES.instanceCooldown) {
			const text = await ctx.ui.input(
				`实例 ${id} 冷却时长（秒，0–86400；0 表示不冷却；留空继承全局默认 ${globalFailover.cooldownSeconds === 0 ? "不冷却" : `${globalFailover.cooldownSeconds}s`}）\n当前：${cooldownText}`,
				raw?.cooldownSeconds === undefined ? "" : String(instance.cooldownSeconds),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已将 ${id} 冷却时长恢复为继承全局默认`, (file) => {
					delete rawInstance(file, id).cooldownSeconds;
				});
				continue;
			}
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 0 || parsed > 86_400) {
				ctx.ui.notify("冷却时长必须是 0 到 86400 的整数秒", "error");
				continue;
			}
			const note = parsed === 0 ? `已关闭 ${id} 的冷却` : `已更新 ${id} 冷却时长为 ${parsed} 秒`;
			commit(ctx, deps, note, (file) => {
				rawInstance(file, id).cooldownSeconds = parsed;
			});
			continue;
		}

		if (field === PANEL_CHOICES.instanceRetry) {
			const text = await ctx.ui.input(
				`实例 ${id} 同实例重试次数（非负整数，用于 5xx/网络错误；留空继承全局默认 ${defaultRetry} 次）\n当前：${retryText}`,
				raw?.retrySameInstance === undefined ? "" : String(instance.retrySameInstance ?? 0),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已将 ${id} 重试次数恢复为继承全局默认`, (file) => {
					delete rawInstance(file, id).retrySameInstance;
				});
				continue;
			}
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 0) {
				ctx.ui.notify("重试次数必须是不小于 0 的整数", "error");
				continue;
			}
			commit(ctx, deps, `已更新 ${id} 同实例重试次数为 ${parsed} 次`, (file) => {
				rawInstance(file, id).retrySameInstance = parsed;
			});
			continue;
		}

		if (field === PANEL_CHOICES.instanceTimeout) {
			const text = await ctx.ui.input(
				`实例 ${id} 请求超时（支持毫秒如 30000 或秒如 30s；留空继承全局默认 ${formatTimeoutLabel(globalTimeout)}）\n当前：${timeoutText}`,
				raw?.timeoutMs === undefined ? "" : formatTimeoutLabel(instance.timeoutMs ?? globalTimeout),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已将 ${id} 请求超时恢复为继承全局默认`, (file) => {
					delete rawInstance(file, id).timeoutMs;
				});
				continue;
			}
			const parsed = parseTimeoutMs(trimmed);
			if (parsed === undefined) {
				ctx.ui.notify("超时时间必须是正整数毫秒，或类似 30s 的正秒数", "error");
				continue;
			}
			commit(ctx, deps, `已更新 ${id} 请求超时为 ${formatTimeoutLabel(parsed)}`, (file) => {
				rawInstance(file, id).timeoutMs = parsed;
			});
			continue;
		}

		if (field === PANEL_CHOICES.instanceConcurrency) {
			const text = await ctx.ui.input(
				`实例 ${id} 并发上限（1–64，默认 4；当前：${instance.concurrency}）`,
				String(instance.concurrency),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已将 ${id} 并发上限恢复为默认 4`, (file) => {
					delete rawInstance(file, id).concurrency;
				});
				continue;
			}
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 1 || parsed > 64) {
				ctx.ui.notify("并发上限必须是 1 到 64 的整数", "error");
				continue;
			}
			commit(ctx, deps, `已更新 ${id} 并发上限为 ${parsed}`, (file) => {
				rawInstance(file, id).concurrency = parsed;
			});
			continue;
		}

		if (field === PANEL_CHOICES.enabled) {
			const current = instance.enabled ? "已启用" : "已禁用";
			const choice = await ctx.ui.select(`实例 ${id} 当前${current}`, [
				PANEL_CHOICES.enable,
				PANEL_CHOICES.disable,
			]);
			if (choice === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的启用状态`, (file) => {
				rawInstance(file, id).enabled = choice === PANEL_CHOICES.enable;
			});
		}
	}
}

async function removeInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const loaded = loadPanel(deps.source);
	const config = loaded.ok ? loaded.config : undefined;
	const target = config?.instances.find((item) => item.id === id);
	const hasOAuthToken = instanceOAuthToken(deps.source, id, config) !== undefined;
	const confirmText = hasOAuthToken
		? "会从配置里移除该实例，以及它在搜索链、抓取链上的引用，并清除该实例的本地 OAuth 令牌。"
		: "会从配置里移除该实例，以及它在搜索链、抓取链上的引用。";
	const confirmed = await ctx.ui.confirm(`删除实例 ${id}?`, confirmText);
	if (!confirmed) return;

	const result = write(deps, (file) => removeInstanceFrom(file, id));
	if (!result.ok) {
		ctx.ui.notify(`未写入：${result.error}。原文件未改动。`, "error");
		return;
	}
	if (hasOAuthToken || target?.usesCloudflareOAuth) {
		deps.source.cloudflareOAuth?.(id, result.config)?.clearToken();
		deps.source.reload();
	}
	const remaining = result.config.instances.length;
	ctx.ui.notify(remaining === 0 ? `已删除 ${id}，配置里没有实例了` : `已删除 ${id}`, "info");
}

async function testInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const loaded = loadPanel(deps.source);
	if (!loaded.ok) {
		ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
		return;
	}
	const instance = loaded.config.instances.find((item) => item.id === id);
	if (instance === undefined) return;

	const reason = instanceUnavailableReason(instance, instance.preset.id === "cloudflare" ? "markdown" : "search");
	if (reason) {
		ctx.ui.notify(`无法测试 ${id}：${reason}`, "warning");
		return;
	}

	const started = Date.now();
	try {
		const { service } = deps.source.snapshot();
		if (instance.preset.id === "cloudflare") {
			const response = await service.extract({ url: TEST_FETCH_URL, instance: id });
			deps.source.recordSuccess(id);
			const degraded = response.degraded ? "，已降级" : "";
			const lines = [
				`连接正常：${response.instance}（${response.providerUsed}）`,
				`抓取 ${TEST_FETCH_URL} 返回 ${response.content.length} 字符，耗时 ${formatDuration(Date.now() - started)}${degraded}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
			return;
		}
		const response = await service.search({
			query: TEST_QUERY,
			limit: 3,
			instance: id,
		});
		deps.source.recordSuccess(id);
		const degraded = response.degraded ? "，已降级" : "";
		const lines = [
			`连接正常：${response.instance}（${response.providerUsed}）`,
			`返回 ${response.results.length} 条，耗时 ${formatDuration(Date.now() - started)}${degraded}`,
		];
		ctx.ui.notify(lines.join("\n"), "info");
	} catch (error) {
		deps.source.recordFailure(id, messageOf(error));
		ctx.ui.notify(`连接失败：${deps.failureText(error, deps.source.configPath)}`, "error");
	}
}

function loadPanel(source: PanelSource): PanelState {
	try {
		const { config, service } = source.snapshot();
		return { ok: true, config, service };
	} catch (error) {
		return { ok: false, error: messageOf(error) };
	}
}

/** 复用 ConfigStore 的原子写、JSONC 保留与并发保护；失败时原文件不被改动。 */
function write(deps: Deps, mutate: (file: ConfigFile) => void): WriteResult {
	try {
		const config = deps.source.store.update(mutate, deps.env, deps.source.resolveOptions?.());
		deps.source.reload();
		return { ok: true, config };
	} catch (error) {
		return { ok: false, error: messageOf(error) };
	}
}

/** 写入后给出结果；非法输入或写入失败时说明原文件未改动。 */
function commit(
	ctx: ExtensionCommandContext,
	deps: Deps,
	done: string,
	mutate: (file: ConfigFile) => void,
): boolean {
	const result = write(deps, mutate);
	if (!result.ok) {
		ctx.ui.notify(`未写入：${result.error}。原文件未改动。`, "error");
		return false;
	}
	if (done) ctx.ui.notify(done, "info");
	return true;
}

/** 新建后的提示：缺什么就提示变量名，不把未配置当成失败。 */
function createdSummary(instance: ResolvedInstance | undefined): string {
	if (!instance) return "已写入配置";
	const quotaNote = instance.keyQuota
		? `；单密钥限额 ${instance.keyQuota.limit} 次/${formatQuotaPeriod(instance.keyQuota.period)}（可在编辑页调整）`
		: "";
	if (instance.status === "partial") return `已创建 ${instance.id}，${stateOf(instance)}${quotaNote}`;
	if (callableInstance(instance)) return `已创建 ${instance.id}，可以调用${quotaNote}`;
	const reason = instance.warnings.join("；") || "凭证待填写";
	return `已创建 ${instance.id}。${reason}${quotaNote}`;
}

async function choosePreset(ctx: ExtensionCommandContext): Promise<PresetId | undefined> {
	const ids = Object.keys(PRESETS);
	const choice = await ctx.ui.select("供应商", ids);
	return choice !== undefined && isPresetId(choice) ? choice : undefined;
}

async function chooseMode(ctx: ExtensionCommandContext): Promise<InstanceMode | undefined> {
	const choice = await ctx.ui.select(
		"接入模式（sdk 直连官方；pool 上游密钥池需 baseUrl；proxy 自定义代理需 baseUrl）",
		[...MODES],
	);
	const mode = MODES.find((item) => item === choice);
	return mode;
}

/** 随机生成实例 id：供应商名加 4 位随机十六进制后缀，避免碰撞已有实例。 */
function randomInstanceId(presetId: PresetId, used: readonly string[]): string {
	const taken = new Set(used);
	for (let attempt = 0; attempt < 32; attempt += 1) {
		const candidate = `${presetId}-${randomBytes(2).toString("hex")}`;
		if (!taken.has(candidate)) return candidate;
	}
	let index = 1;
	while (taken.has(`${presetId}-${index}`)) index += 1;
	return `${presetId}-${index}`;
}

function instanceIds(source: PanelSource): string[] {
	const loaded = loadPanel(source);
	return loaded.ok ? loaded.config.instances.map((instance) => instance.id) : [];
}

/** 各供应商 baseUrl 需要填写到的路径层级说明；与 base-url.ts 的 canonicalBase/joinUrl 一致。 */
const BASE_URL_GUIDE: Readonly<Record<PresetId, string>> = {
	tavily: "只需填到域名或反代前缀（如 https://proxy.example.com），不要包含 /search 或 /extract",
	exa: "只需填到域名或反代前缀（如 https://proxy.example.com），不要包含 /search 或 /contents",
	firecrawl: "只需填到域名或反代前缀（如 https://proxy.example.com），结尾 /v2 会自动处理，不要包含 /search 或 /scrape",
	deepseek: "只需填到域名或反代前缀（如 https://proxy.example.com），结尾 /v1 会自动处理，不要包含 /tools/search",
	xai: "只需填到域名或反代前缀（如 https://proxy.example.com 或 .../v1），结尾 /v1 会自动处理，不要包含 /responses",
	cloudflare: "只需填到域名或 /client 前缀（如 https://proxy.example.com/client，结尾 /v4 会自动处理），不要包含 /accounts/...",
	anysearch: "只需填到域名或反代前缀（如 https://proxy.example.com），结尾 /v1 会自动处理，不要包含 /search",
	tencent: "只需填到域名或反代前缀（如 https://api.wsa.cloud.tencent.com），不要包含 /SearchPro",
	baidu: "官方默认地址为 https://qianfan.baidubce.com；只需填到域名或反代前缀，不要包含 /v2/ai_search/web_search 或 /v2/ai_search/web_fetch",
	kimi: "官方地址为 https://api.moonshot.cn；只需填到域名或反代前缀，不要包含 /v1/tools/search_pro 或 /v1/tools/fetch",
	zhipu: "官方默认 https://open.bigmodel.cn；只需填到域名或反代前缀，不要包含 /api/paas/v4/web_search 或 /api/paas/v4/reader",
};

function baseUrlPrompt(
	presetId: PresetId,
	kind: "create" | "edit",
	mode: InstanceMode,
	currentBaseUrl?: string,
): string {
	const preset = PRESETS[presetId];
	const guide = BASE_URL_GUIDE[presetId];
	if (kind === "create") {
		return `baseUrl（${mode} 模式必填；官方默认：${preset.baseUrl}）\n${guide}`;
	}
	const tail = mode === "sdk" ? `留空恢复官方默认 ${preset.baseUrl}` : `${mode} 模式必填`;
	return `新 baseUrl（当前：${currentBaseUrl ?? preset.baseUrl}；${tail}）\n${guide}`;
}

/** 新建时采集凭证：pool 模式只填单个网关密钥，sdk/proxy 支持逗号批量或逐组连续添加。 */
async function collectCredentials(
	ctx: ExtensionCommandContext,
	presetId: PresetId,
	mode: InstanceMode,
): Promise<string[] | undefined> {
	const first = await ctx.ui.input(
		createCredentialPrompt(presetId, mode, 1),
		KEY_PLACEHOLDER[presetId],
	);
	if (first === undefined) return undefined;
	const keys = uniqueKeys(splitKeys(first));
	if (mode === "pool" || keys.length === 0) return keys;

	for (;;) {
		const summary = keys.map(maskedKey).join(", ");
		const next = await ctx.ui.select(
			`已添加 ${keys.length} 组凭证（${summary}），${mode} 模式支持多密钥轮换`,
			[PANEL_CHOICES.keysDone, PANEL_CHOICES.keysAddMore],
		);
		if (next === undefined) return undefined;
		if (next === PANEL_CHOICES.keysDone) return keys;

		const extra = await ctx.ui.input(
			createCredentialPrompt(presetId, mode, keys.length + 1),
			KEY_PLACEHOLDER[presetId],
		);
		if (extra === undefined) return undefined;
		const added = splitKeys(extra);
		if (added.length === 0) return keys;
		for (const key of added) {
			if (!keys.includes(key)) keys.push(key);
		}
	}
}

/** 编辑页凭据管理：TUI 下使用可视化快捷键列表（支持按 d/Del 删除、Enter 排序、a 添加、e 修改、c 清空、Esc 保存）。 */
async function manageKeys(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
		await manageKeysCustom(ctx, deps, id);
		return;
	}
	await manageKeysFallback(ctx, deps, id);
}

async function manageKeysFallback(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}
		const instance = loaded.config.instances.find((item) => item.id === id);
		if (instance === undefined) return;

		const maskedList = instance.keys.map(maskedKey).join(", ") || "无";
		const title = `实例 ${id} 凭据管理（共 ${instance.keys.length} 组：${maskedList}）`;
		const actions = instance.mode === "pool"
			? [
					PANEL_CHOICES.keyReplacePool,
					...(instance.keys.length > 0 ? [PANEL_CHOICES.keyClear] : []),
					PANEL_CHOICES.back,
				]
			: [
					PANEL_CHOICES.keyAdd,
					...(instance.keys.length > 0 ? [PANEL_CHOICES.keyRemove] : []),
					PANEL_CHOICES.keyReplace,
					...(instance.keys.length > 0 ? [PANEL_CHOICES.keyClear] : []),
					PANEL_CHOICES.back,
				];

		const action = await ctx.ui.select(title, actions);
		if (action === undefined || action === PANEL_CHOICES.back) return;

		if (action === PANEL_CHOICES.keyAdd) {
			const text = await ctx.ui.input(
				addCredentialPrompt(instance.preset.id),
				KEY_PLACEHOLDER[instance.preset.id],
			);
			if (text === undefined) continue;
			const added = splitKeys(text);
			if (added.length === 0) continue;
			let count = 0;
			let total = instance.keys.length;
			const saved = commit(ctx, deps, "", (file) => {
				const raw = rawInstance(file, id);
				const current = Array.isArray(raw.keys)
					? raw.keys.filter((item): item is string => typeof item === "string")
					: [];
				for (const key of added) {
					if (!current.includes(key)) {
						current.push(key);
						count += 1;
					}
				}
				raw.keys = current;
				total = current.length;
			});
			if (!saved) continue;
			if (count > 0) ctx.ui.notify(`已添加 ${count} 组凭证（当前共 ${total} 组）`, "info");
			else ctx.ui.notify("输入的凭证已存在，未重复添加", "info");
			continue;
		}

		if (action === PANEL_CHOICES.keyRemove) {
			const items = instance.keys.map((key, index) => `#${index + 1} ${maskedKey(key)}`);
			const picked = await ctx.ui.select(`选择要从 ${id} 移除的凭证`, [...items, PANEL_CHOICES.back]);
			if (picked === undefined || picked === PANEL_CHOICES.back) continue;
			const index = items.indexOf(picked);
			if (index < 0) continue;
			const remaining = instance.keys.length - 1;
			commit(ctx, deps, `已移除第 ${index + 1} 组凭证（剩余 ${remaining} 组）`, (file) => {
				const raw = rawInstance(file, id);
				const current = Array.isArray(raw.keys)
					? raw.keys.filter((item): item is string => typeof item === "string")
					: [];
				current.splice(index, 1);
				raw.keys = current;
			});
			continue;
		}

		if (action === PANEL_CHOICES.keyReplace || action === PANEL_CHOICES.keyReplacePool) {
			const text = await ctx.ui.input(
				editCredentialPrompt(instance.preset.id, maskedList, instance.mode),
				KEY_PLACEHOLDER[instance.preset.id],
			);
			if (text === undefined) continue;
			commit(ctx, deps, `已更新 ${id} 的凭证`, (file) => {
				rawInstance(file, id).keys = uniqueKeys(splitKeys(text));
			});
			continue;
		}

		if (action === PANEL_CHOICES.keyClear) {
			commit(ctx, deps, `已清空 ${id} 的全部凭证`, (file) => {
				rawInstance(file, id).keys = [];
			});
		}
	}
}

/** 编辑页按密钥调用限额管理：设置单密钥上限、自定义轮转周期、查看或校准用量。 */
async function manageKeyQuota(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}
		const instance = loaded.config.instances.find((item) => item.id === id);
		if (instance === undefined) return;

		const raw = findRawInstance(loaded.config.file, id);
		const quota = instance.keyQuota;
		const defaultQuota = instance.preset.defaultKeyQuota;
		const ruleLabel = quota
			? `单密钥 ${quota.limit} 次/${formatQuotaPeriod(quota.period)}`
			: defaultQuota
				? "已关闭（已覆盖默认限额）"
				: "未启用";
		const usageSummary = formatInstanceQuotaSummary(deps.source.usage, instance, deps.env);
		const title = usageSummary
			? `实例 ${id} 调用限额（${ruleLabel} · ${usageSummary}）`
			: `实例 ${id} 调用限额（${ruleLabel}）`;

		const actions: string[] = [PANEL_CHOICES.quotaLimit];
		if (quota) actions.push(PANEL_CHOICES.quotaPeriod);
		if (quota && deps.source.usage && instance.keys.length > 0) actions.push(PANEL_CHOICES.quotaUsage);
		if (quota) actions.push(PANEL_CHOICES.quotaDisable);
		if (defaultQuota && raw?.keyQuota !== undefined) actions.push(PANEL_CHOICES.quotaRestoreDefault);
		actions.push(PANEL_CHOICES.back);

		const action = await ctx.ui.select(title, actions);
		if (action === undefined || action === PANEL_CHOICES.back) return;

		if (action === PANEL_CHOICES.quotaLimit) {
			const current = quota ? String(quota.limit) : "未启用";
			const defaultPeriod = quota?.period ?? defaultQuota?.period ?? "month";
			const text = await ctx.ui.input(
				`单密钥每周期最大调用次数（正整数；当前：${current}，周期：${formatQuotaPeriod(defaultPeriod)}）`,
				String(quota?.limit ?? defaultQuota?.limit ?? 2000),
			);
			if (text === undefined || !text.trim()) continue;
			const parsed = Number(text.trim());
			if (!Number.isInteger(parsed) || parsed < 1) {
				ctx.ui.notify("限额次数必须是不小于 1 的整数", "error");
				continue;
			}
			commit(ctx, deps, `已更新 ${id} 单密钥限额为 ${parsed} 次/${formatQuotaPeriod(defaultPeriod)}`, (file) => {
				rawInstance(file, id).keyQuota = { limit: parsed, period: defaultPeriod };
			});
			continue;
		}

		if (action === PANEL_CHOICES.quotaPeriod && quota) {
			const text = await ctx.ui.input(
				`重置周期（当前：${quota.period} / ${formatQuotaPeriod(quota.period)}）\n`
				+ "自然周期：month（自然月，默认）、week（自然周）、day（自然日）、year（自然年）\n"
				+ "自定义时长：24h、7d、30d、2w 等",
				quota.period,
			);
			if (text === undefined || !text.trim()) continue;
			const parsed = parseQuotaPeriod(text);
			if (!parsed) {
				ctx.ui.notify("不支持的周期（支持 day、week、month、year，或 24h、7d、30d、2w 等）", "error");
				continue;
			}
			commit(ctx, deps, `已更新 ${id} 重置周期为 ${formatQuotaPeriod(parsed.canonical)}（${parsed.canonical}）`, (file) => {
				rawInstance(file, id).keyQuota = { limit: quota.limit, period: parsed.canonical };
			});
			continue;
		}

		if (action === PANEL_CHOICES.quotaUsage && quota && deps.source.usage) {
			await manageQuotaUsage(ctx, deps, instance, quota);
			continue;
		}

		if (action === PANEL_CHOICES.quotaDisable) {
			commit(ctx, deps, `已关闭 ${id} 的单密钥调用限额`, (file) => {
				const target = rawInstance(file, id);
				if (defaultQuota) target.keyQuota = false;
				else delete target.keyQuota;
			});
			continue;
		}

		if (action === PANEL_CHOICES.quotaRestoreDefault && defaultQuota) {
			commit(
				ctx,
				deps,
				`已恢复 ${id} 的默认限额（${defaultQuota.limit} 次/${formatQuotaPeriod(defaultQuota.period)}）`,
				(file) => {
					delete rawInstance(file, id).keyQuota;
				},
			);
		}
	}
}

async function manageQuotaUsage(
	ctx: ExtensionCommandContext,
	deps: Deps,
	instance: ResolvedInstance,
	quota: NonNullable<ResolvedInstance["keyQuota"]>,
): Promise<void> {
	const usage = deps.source.usage;
	if (!usage) return;
	const rawKeys = instance.mode === "pool" ? instance.keys.slice(0, 1) : instance.keys;

	for (;;) {
		const entries = rawKeys.map((rawKey, index) => {
			const resolved = resolveSecret(rawKey, deps.env);
			const masked = maskedKey(rawKey);
			if (!resolved) {
				return {
					rawKey,
					resolved: undefined as string | undefined,
					masked,
					label: `#${index + 1} ${masked} · 环境变量未设置`,
				};
			}
			let detail: string;
			try {
				const snap = usage.snapshotOne(instance.preset.id, resolved, quota);
				const resetText = snap.windowEnd === undefined ? "" : `，重置 ${formatResetTime(snap.windowEnd)}`;
				detail = `已用 ${snap.used}/${snap.limit}（剩余 ${snap.remaining}${resetText}）`;
			} catch (error) {
				detail = `用量读取失败：${messageOf(error)}`;
			}
			return {
				rawKey,
				resolved,
				masked,
				label: `#${index + 1} ${masked} · ${detail}`,
			};
		});

		const picked = await ctx.ui.select(
			`实例 ${instance.id} 各密钥用量（周期：${formatQuotaPeriod(quota.period)}）`,
			[...entries.map((entry) => entry.label), PANEL_CHOICES.back],
		);
		if (picked === undefined || picked === PANEL_CHOICES.back) return;

		const entry = entries.find((item) => item.label === picked);
		if (!entry) continue;
		if (!entry.resolved) {
			ctx.ui.notify("该凭证对应的环境变量未设置，无法调整用量", "warning");
			continue;
		}

		const action = await ctx.ui.select(`密钥 ${entry.masked}`, [
			PANEL_CHOICES.quotaCalibrateKey,
			PANEL_CHOICES.quotaResetKey,
			PANEL_CHOICES.back,
		]);
		if (action === undefined || action === PANEL_CHOICES.back) continue;

		if (action === PANEL_CHOICES.quotaResetKey) {
			try {
				usage.setUsage(instance.preset.id, entry.resolved, quota, 0);
				ctx.ui.notify(`已清零 ${entry.masked} 在当前周期的已用次数`, "info");
			} catch (error) {
				ctx.ui.notify(`写入用量失败：${messageOf(error)}`, "error");
			}
			continue;
		}

		if (action === PANEL_CHOICES.quotaCalibrateKey) {
			let current = 0;
			try {
				current = usage.snapshotOne(instance.preset.id, entry.resolved, quota).used;
			} catch {
				current = 0;
			}
			const text = await ctx.ui.input(
				`输入 ${entry.masked} 当前周期已用次数（非负整数；当前：${current}/${quota.limit}）`,
				String(current),
			);
			if (text === undefined || !text.trim()) continue;
			const next = Number(text.trim());
			if (!Number.isInteger(next) || next < 0) {
				ctx.ui.notify("已用次数必须是不小于 0 的整数", "error");
				continue;
			}
			try {
				usage.setUsage(instance.preset.id, entry.resolved, quota, next);
				ctx.ui.notify(`已更新 ${entry.masked} 当前周期已用次数为 ${next}/${quota.limit}`, "info");
			} catch (error) {
				ctx.ui.notify(`写入用量失败：${messageOf(error)}`, "error");
			}
		}
	}
}

function uniqueKeys(keys: string[]): string[] {
	return [...new Set(keys)];
}

/** pi 的 ExtensionInputComponent 忽略 placeholder 参数，因此各供应商的格式说明必须写进标题。 */
function createCredentialPrompt(presetId: PresetId, mode: InstanceMode, index: number): string {
	const nth = index > 1 ? `第 ${index} 组` : "";
	const multiHint = mode === "pool"
		? "pool 模式只需填写 1 个上游网关密钥；留空稍后填写"
		: index > 1
			? "可继续填 1 组或逗号分隔多组；留空结束添加"
			: "支持环境变量 ${VAR}，多组可用逗号分隔或下一步继续添加；留空稍后填写";
	if (presetId === "tencent") {
		return (
			`腾讯云元宝搜索${nth}服务 API Key（在控制台「概览 > 服务 API KEY 方式」创建，格式如 sk-...）\n`
			+ `示例：\${TENCENTCLOUD_WSA_APIKEY}；${multiHint}`
		);
	}
	if (presetId === "cloudflare") {
		return `Cloudflare ${nth}API Token（示例：\${CF_API_TOKEN}；${multiHint}）`;
	}
	if (presetId === "anysearch") {
		return index > 1
			? `AnySearch ${nth}凭证（逗号分隔可填多组；留空结束添加）`
			: "AnySearch 凭证（免 Key 可直接匿名使用，回车留空即可；如有 Key 可填写）";
	}
	return `${presetId} ${nth}API Key（示例：${KEY_PLACEHOLDER[presetId]}；${multiHint}）`;
}

function addCredentialPrompt(presetId: PresetId): string {
	if (presetId === "tencent") {
		return (
			"添加腾讯云元宝搜索服务 API Key（格式如 sk-...；可逗号分隔多组）\n"
			+ "示例：${TENCENTCLOUD_WSA_APIKEY}"
		);
	}
	if (presetId === "cloudflare") {
		return "添加 Cloudflare API Token（示例：${CF_API_TOKEN}；可逗号分隔多组）";
	}
	return `添加 ${presetId} API Key（示例：${KEY_PLACEHOLDER[presetId]}；可逗号分隔多组）`;
}

function editCredentialPrompt(presetId: PresetId, masked: string, mode: InstanceMode): string {
	const scope = mode === "pool" ? "单个网关密钥" : "多组密钥用逗号分隔";
	if (presetId === "tencent") {
		return (
			`腾讯云元宝搜索新服务 API Key（当前 ${masked}；留空清空）\n`
			+ `示例：\${TENCENTCLOUD_WSA_APIKEY}，${scope}`
		);
	}
	if (presetId === "cloudflare") {
		return `Cloudflare 新 API Token（当前 ${masked}；示例：\${CF_API_TOKEN}；留空清空）`;
	}
	if (presetId === "anysearch") {
		return `AnySearch 新凭证（当前 ${masked}；留空即匿名调用）`;
	}
	return `新凭证（当前 ${masked}；示例：${KEY_PLACEHOLDER[presetId]}，${scope}；留空清空）`;
}

type OAuthDialogOutcome =
	| { kind: "ok"; result: LoginResult }
	| { kind: "error"; message: string }
	| { kind: "cancelled" };

async function resolveLoginTargetInstance(
	ctx: ExtensionCommandContext,
	options: PanelOptions,
	config: LoadedConfig,
	instanceId?: string,
): Promise<string | undefined> {
	const eligible = config.instances.filter((item) => item.usesCloudflareOAuth);
	if (instanceId !== undefined) {
		const matched = config.instances.find((item) => item.id === instanceId);
		if (!matched) {
			ctx.ui.notify(`实例不存在：${instanceId}`, "warning");
			return undefined;
		}
		if (!matched.usesCloudflareOAuth) {
			ctx.ui.notify(
				`实例 ${instanceId} 未启用 Cloudflare OAuth（仅未配置静态 keys 的启用 cloudflare sdk 实例可用）`,
				"warning",
			);
			return undefined;
		}
		return matched.id;
	}

	if (eligible.length === 0) {
		ctx.ui.notify("配置中尚无可用的 Cloudflare OAuth 实例，请先在 /search 新建一个 Cloudflare（OAuth）实例", "warning");
		return undefined;
	}
	if (eligible.length === 1) return eligible[0]!.id;

	if (typeof ctx.ui.select !== "function") {
		ctx.ui.notify(
			`存在多个 Cloudflare OAuth 实例（${eligible.map((item) => item.id).join("、")}），请指定实例：/search login cloudflare <实例>`,
			"warning",
		);
		return undefined;
	}

	const choices = eligible.map((item) => {
		const token = instanceOAuthToken(options.source, item.id, config);
		const suffix = token
			? token.account_id
				? `已登录：${token.account_id}`
				: "已登录"
			: "未登录";
		return { id: item.id, label: `${item.id}（${suffix}）` };
	});
	const picked = await ctx.ui.select("选择要登录的 Cloudflare OAuth 实例", choices.map((item) => item.label));
	if (picked === undefined) {
		ctx.ui.notify("已取消 Cloudflare OAuth 登录", "info");
		return undefined;
	}
	return choices.find((item) => item.label === picked)?.id;
}

async function resolveLogoutTargetInstance(
	ctx: ExtensionCommandContext,
	options: PanelOptions,
	config: LoadedConfig,
	instanceId?: string,
): Promise<string | undefined> {
	if (instanceId !== undefined) {
		if (!/^[A-Za-z0-9_-]+$/.test(instanceId)) {
			ctx.ui.notify(`实例不存在：${instanceId}`, "warning");
			return undefined;
		}
		return instanceId;
	}

	const stored = options.source.oauthTokens?.() ?? {};
	const ids = new Set<string>(Object.keys(stored));
	for (const item of config.instances) {
		if (item.usesCloudflareOAuth && instanceOAuthToken(options.source, item.id, config)) {
			ids.add(item.id);
		}
	}
	if (options.source.legacyToken?.()) ids.add(LEGACY_OAUTH_TARGET);
	const loggedInIds = [...ids];
	if (loggedInIds.length === 0) {
		ctx.ui.notify("当前未登录 Cloudflare OAuth", "info");
		return undefined;
	}
	if (loggedInIds.length === 1) return loggedInIds[0]!;

	if (typeof ctx.ui.select !== "function") {
		ctx.ui.notify(
			`存在多个已登录的 Cloudflare OAuth 实例（${loggedInIds.join("、")}），请指定实例：/search logout cloudflare <实例>`,
			"warning",
		);
		return undefined;
	}

	const choices = loggedInIds.map((id) => {
		if (id === LEGACY_OAUTH_TARGET) return { id, label: "旧版 OAuth 授权" };
		const token = Object.hasOwn(stored, id) ? stored[id] : instanceOAuthToken(options.source, id, config);
		return { id, label: token?.account_id ? `${id}（accountId ${token.account_id}）` : id };
	});
	const picked = await ctx.ui.select("选择要退出的 Cloudflare OAuth 实例", choices.map((item) => item.label));
	if (picked === undefined) {
		ctx.ui.notify("已取消 Cloudflare OAuth 退出", "info");
		return undefined;
	}
	return choices.find((item) => item.label === picked)?.id;
}

/** 打开 Cloudflare OAuth 登录页面（优先使用 pi 原生 LoginDialogComponent），完成换发与单实例 accountId 回填。 */
export async function runCloudflareLogin(
	ctx: ExtensionCommandContext,
	options: PanelOptions,
	instanceId?: string,
): Promise<boolean> {
	const loaded = loadPanel(options.source);
	if (!loaded.ok) {
		ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
		return false;
	}
	const targetId = await resolveLoginTargetInstance(ctx, options, loaded.config, instanceId);
	if (!targetId) return false;

	const oauth = options.source.cloudflareOAuth?.(targetId, loaded.config);
	if (!oauth) {
		ctx.ui.notify("当前运行环境未启用 Cloudflare OAuth", "error");
		return false;
	}

	const { authorizeUrl, state } = oauth.beginLogin();
	const outcome = ctx.mode === "tui" && typeof ctx.ui.custom === "function"
		? (await showCloudflareLoginDialog(ctx, oauth, targetId, authorizeUrl, state)) ?? { kind: "cancelled" as const }
		: await showCloudflareLoginFallback(ctx, oauth, targetId, authorizeUrl, state);

	if (outcome.kind === "cancelled") {
		ctx.ui.notify("已取消 Cloudflare OAuth 登录", "info");
		return false;
	}
	if (outcome.kind === "error") {
		ctx.ui.notify(`Cloudflare OAuth 登录失败（${targetId}）：${outcome.message}`, "error");
		return false;
	}

	options.source.reload();
	const parts = [`Cloudflare OAuth 登录成功（${targetId}）`];
	if (outcome.result.token.account_id) parts.push(`Account ID：${outcome.result.token.account_id}`);
	if (outcome.result.updatedInstances.length > 0) {
		parts.push(`已回填实例：${outcome.result.updatedInstances.join(", ")}`);
	}
	if (outcome.result.warning) parts.push(`注意：${outcome.result.warning}`);
	ctx.ui.notify(parts.join("；"), outcome.result.warning ? "warning" : "info");
	return true;
}

/** 撤销指定实例的远端 Cloudflare OAuth 授权并删除本地令牌文件。 */
export async function runCloudflareLogout(
	ctx: ExtensionCommandContext,
	options: PanelOptions,
	instanceId?: string,
): Promise<void> {
	let targetId = instanceId;
	let result: LogoutResult;
	try {
		if (targetId !== LEGACY_OAUTH_TARGET) {
			const loaded = loadPanel(options.source);
			if (!loaded.ok) throw new Error(`读取配置失败：${loaded.error}`);
			targetId = await resolveLogoutTargetInstance(ctx, options, loaded.config, instanceId);
			if (!targetId) return;
		}
		if (targetId === LEGACY_OAUTH_TARGET && options.source.logoutLegacy) {
			result = await options.source.logoutLegacy();
		} else {
			const oauth = options.source.cloudflareOAuth?.(targetId);
			if (!oauth) throw new Error("当前运行环境未启用 Cloudflare OAuth");
			result = await oauth.logout();
		}
	} catch (error) {
		ctx.ui.notify(`Cloudflare OAuth 退出失败：${messageOf(error)}`, "error");
		return;
	}
	options.source.reload();
	if (!result.token) {
		ctx.ui.notify(`实例 ${targetId} 当前未登录 Cloudflare OAuth`, "info");
		return;
	}
	if (result.warning) {
		ctx.ui.notify(`已清除实例 ${targetId} 的本地 Cloudflare OAuth 令牌（${result.warning}）`, "warning");
		return;
	}
	ctx.ui.notify(`已退出 Cloudflare OAuth（${targetId}）并清除本地令牌`, "info");
}

/** 动态铺满终端宽度的分隔线，完全依赖宿主传入的 theme，不依赖内部单例。 */
class Divider implements Component {
	private readonly theme: Theme;

	constructor(theme: Theme) {
		this.theme = theme;
	}

	render(width: number): string[] {
		return [this.theme.fg("dim", "─".repeat(Math.max(1, width)))];
	}

	invalidate(): void {}
}

/** Cloudflare OAuth 交互式登录页：展示可点击链接、操作指引、粘贴输入框与换发进度。 */
class CloudflareLoginDialog extends Container {
	readonly input: Input;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly statusText: Text;
	private readonly onCancel: () => void;
	private submitting = false;
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		instanceId: string,
		authorizeUrl: string,
		onSubmit: (raw: string) => Promise<void>,
		onCancel: () => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.onCancel = onCancel;

		const clickHint = process.platform === "darwin" ? "Cmd+Click 打开" : "Ctrl+Click 打开";
		this.addChild(new Divider(theme));
		this.addChild(new Text(theme.fg("accent", theme.bold(`Cloudflare OAuth 登录（${instanceId}）`)), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", hyperlink(authorizeUrl, authorizeUrl)), 1, 0));
		this.addChild(new Text(theme.fg("dim", `（${clickHint}，或直接复制上方链接到浏览器）`), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				theme.fg(
					"text",
					"1. 在浏览器中打开上方链接并同意 Cloudflare 授权。\n"
						+ "2. 授权完成后，把回调页显示的授权码（code）或完整回调链接粘贴到下方并回车：",
				),
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));

		this.input = new Input();
		this.input.onSubmit = () => {
			if (this.submitting) return;
			this.submitting = true;
			const raw = this.input.getValue();
			this.setStatus("正在向 Cloudflare 换取令牌并获取 Account ID...");
			void onSubmit(raw);
		};
		this.input.onEscape = () => this.onCancel();
		this.addChild(this.input);

		this.statusText = new Text(theme.fg("dim", "Enter 提交 · Esc 取消"), 1, 0);
		this.addChild(this.statusText);
		this.addChild(new Divider(theme));
	}

	setStatus(message: string): void {
		this.statusText.setText(this.theme.fg("warning", message));
		this.tui.requestRender();
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel") || data === "\x1b") {
			this.onCancel();
			return;
		}
		if (!this.submitting) this.input.handleInput(data);
	}
}

async function showCloudflareLoginDialog(
	ctx: ExtensionCommandContext,
	oauth: PanelOAuth,
	instanceId: string,
	authorizeUrl: string,
	state: string,
): Promise<OAuthDialogOutcome> {
	return ctx.ui.custom<OAuthDialogOutcome>((tui, theme, keybindings, done) => {
		return new CloudflareLoginDialog(
			tui,
			theme,
			keybindings,
			instanceId,
			authorizeUrl,
			async (raw) => {
				try {
					const parsed = parseAuthorizationCode(raw, state);
					const result = await oauth.completeLogin(parsed.code, state);
					done({ kind: "ok", result });
				} catch (error) {
					done({ kind: "error", message: messageOf(error) });
				}
			},
			() => done({ kind: "cancelled" }),
		);
	});
}

async function showCloudflareLoginFallback(
	ctx: ExtensionCommandContext,
	oauth: PanelOAuth,
	instanceId: string,
	authorizeUrl: string,
	state: string,
): Promise<OAuthDialogOutcome> {
	const raw = await ctx.ui.input(
		`Cloudflare OAuth 登录（${instanceId}）\n请在浏览器打开：\n${authorizeUrl}\n授权后粘贴回调页显示的授权码（code）或完整回调链接`,
		"code 或完整回调链接",
	);
	if (raw === undefined) return { kind: "cancelled" };
	try {
		const parsed = parseAuthorizationCode(raw, state);
		const result = await oauth.completeLogin(parsed.code, state);
		return { kind: "ok", result };
	} catch (error) {
		return { kind: "error", message: messageOf(error) };
	}
}

export interface ChainOrderItem {
	id: string;
	preset: PresetId;
	mode: InstanceMode;
	statusLabel: string;
	included: boolean;
	callable: boolean;
	coolingSeconds: number;
}

export type ChainOrderOutcome =
	| { kind: "save"; chain: string[]; resetToDefault: boolean; changed: boolean }
	| { kind: "cancel" };

/** 构造搜索或抓取链的可视化排序初始状态与默认顺序。 */
export function buildChainOrderState(
	config: LoadedConfig,
	kind: ChainKind,
	service?: PanelService,
): { items: ChainOrderItem[]; defaultItems: ChainOrderItem[]; explicit: boolean } {
	const eligible = config.instances.filter((instance) => instance.preset.capabilities[kind]);
	const orderIndex = new Map(config.instances.map((instance, index) => [instance.id, index]));

	const toItem = (instance: ResolvedInstance, included: boolean): ChainOrderItem => {
		const poolCooling = service?.poolState(instance.id).filter((state) => state.cooling) ?? [];
		const poolMax = poolCooling.length > 0 ? Math.max(...poolCooling.map((state) => state.cooldownSecondsLeft)) : 0;
		const coolingSeconds = Math.max(poolMax, service?.cooldownSecondsLeft?.(instance.id) ?? 0);
		return {
			id: instance.id,
			preset: instance.preset.id,
			mode: instance.mode,
			statusLabel: instanceStatusLabel(instance),
			included,
			callable: callableInstance(instance),
			coolingSeconds,
		};
	};

	const defaultIncluded = eligible
		.filter((instance) => chainPosition(instance, kind) !== undefined)
		.sort((left, right) => {
			const diff = (chainPosition(left, kind) ?? 0) - (chainPosition(right, kind) ?? 0);
			if (diff !== 0) return diff;
			return (orderIndex.get(left.id) ?? 0) - (orderIndex.get(right.id) ?? 0);
		});
	const defaultIncludedIds = new Set(defaultIncluded.map((instance) => instance.id));
	const defaultExcluded = eligible.filter((instance) => !defaultIncludedIds.has(instance.id));
	const defaultItems = [
		...defaultIncluded.map((instance) => toItem(instance, true)),
		...defaultExcluded.map((instance) => toItem(instance, false)),
	];

	const rawChain = kind === "search" ? config.file.defaultChain : config.file.fetchChain;
	if (!Array.isArray(rawChain)) {
		return { items: cloneOrderItems(defaultItems), defaultItems, explicit: false };
	}

	const byId = new Map(eligible.map((instance) => [instance.id, instance]));
	const seen = new Set<string>();
	const included: ChainOrderItem[] = [];
	for (const entry of rawChain) {
		if (typeof entry !== "string" || seen.has(entry)) continue;
		const matched = byId.get(entry);
		if (!matched) continue;
		seen.add(entry);
		included.push(toItem(matched, true));
	}
	const excluded = [...defaultIncluded, ...defaultExcluded]
		.filter((instance) => !seen.has(instance.id))
		.map((instance) => toItem(instance, false));

	return { items: [...included, ...excluded], defaultItems, explicit: true };
}

function cloneOrderItems(items: readonly ChainOrderItem[]): ChainOrderItem[] {
	return items.map((item) => ({ ...item }));
}

function includedCountOf(items: readonly ChainOrderItem[]): number {
	let count = 0;
	for (const item of items) {
		if (item.included) count += 1;
	}
	return count;
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function matchesUp(keybindings: KeybindingsManager, data: string): boolean {
	return keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up) || matchesKey(data, "k");
}

function matchesDown(keybindings: KeybindingsManager, data: string): boolean {
	return keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down) || matchesKey(data, "j");
}

function matchesConfirm(keybindings: KeybindingsManager, data: string): boolean {
	return keybindings.matches(data, "tui.select.confirm") || matchesKey(data, Key.enter) || data === "\r" || data === "\n";
}

function matchesEscape(data: string): boolean {
	return matchesKey(data, Key.escape) || data === "\x1b";
}

function matchesCtrlC(data: string): boolean {
	return matchesKey(data, Key.ctrl("c")) || data === "\x03";
}

function matchesDelete(data: string): boolean {
	return matchesKey(data, "d")
		|| matchesKey(data, Key.shift("d"))
		|| matchesKey(data, Key.delete)
		|| matchesKey(data, Key.backspace)
		|| data === "\x7f"
		|| data === "\b";
}

export interface KeyManagerRow {
	raw: string;
	masked: string;
	status?: string;
}

export type KeyManagerOutcome =
	| { kind: "save"; keys: string[]; changed: boolean }
	| { kind: "cancel" }
	| { kind: "add"; keys: string[]; cursor: number; dirty: boolean }
	| { kind: "edit"; keys: string[]; index: number; dirty: boolean };

/** 凭据可视化管理对话框：↑/↓ 选择、d/Del 删除、Enter 抓取调序、a 添加、e 修改、c 清空、Esc 保存退出。 */
export class KeyManagerDialog implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly instanceId: string;
	private readonly mode: InstanceMode;
	private readonly initialKeys: string[];
	private readonly onDone: (outcome: KeyManagerOutcome) => void;
	private rows: KeyManagerRow[];
	private cursor: number;
	private grabbed = false;
	private dirty: boolean;
	private statusNote?: string;
	private beforeGrab?: { rows: KeyManagerRow[]; cursor: number; dirty: boolean };

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		state: {
			instanceId: string;
			mode: InstanceMode;
			rows: KeyManagerRow[];
			initialKeys: string[];
			cursor?: number;
			dirty?: boolean;
			statusNote?: string;
		},
		onDone: (outcome: KeyManagerOutcome) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.instanceId = state.instanceId;
		this.mode = state.mode;
		this.initialKeys = [...state.initialKeys];
		this.rows = state.rows.map((row) => ({ ...row }));
		this.cursor = Math.max(0, Math.min(state.cursor ?? 0, Math.max(0, this.rows.length - 1)));
		this.dirty = state.dirty ?? !sameStringList(this.initialKeys, this.rows.map((row) => row.raw));
		this.statusNote = state.statusNote;
		this.onDone = onDone;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const w = Math.max(20, width);
		const rule = this.theme.fg("dim", "─".repeat(w));
		const dirtyTag = this.dirty ? " · 已修改（Esc 保存）" : "";
		const modeNote = this.mode === "pool" ? " · pool 单网关密钥" : "";

		const lines: string[] = [
			rule,
			truncateToWidth(
				this.theme.fg("accent", this.theme.bold(` 实例 ${this.instanceId} 凭据管理（共 ${this.rows.length} 组${modeNote}）${dirtyTag}`)),
				w,
			),
		];
		if (this.statusNote) {
			lines.push(truncateToWidth(this.theme.fg("warning", ` ${this.statusNote}`), w));
		}
		lines.push("");

		if (this.rows.length === 0) {
			lines.push(truncateToWidth(this.theme.fg("dim", "   （暂无凭据，按 a 添加）"), w));
		} else {
			const total = this.rows.length;
			const visible = Math.min(total, MAX_VISIBLE_CHAIN_ROWS);
			let start = 0;
			if (total > visible) {
				start = Math.max(0, Math.min(this.cursor - Math.floor(visible / 2), total - visible));
			}
			const end = start + visible;
			if (start > 0) {
				lines.push(truncateToWidth(this.theme.fg("dim", `   ↑ 还有 ${start} 组`), w));
			}

			for (let index = start; index < end; index += 1) {
				const row = this.rows[index]!;
				const selected = index === this.cursor;
				const moving = selected && this.grabbed;
				const pointer = moving ? "↕" : selected ? "❯" : " ";
				const rank = `${String(index + 1).padStart(2, " ")}.`;
				const tag = moving ? " [移动中]" : "";
				const status = row.status ? ` · ${row.status}` : "";
				const rawLine = ` ${pointer} ${rank}${tag} ${row.masked}${status}`;
				const styled = moving
					? this.theme.fg("warning", this.theme.bold(rawLine))
					: selected
						? this.theme.fg("accent", this.theme.bold(rawLine))
						: this.theme.fg("text", rawLine);
				lines.push(truncateToWidth(styled, w));
			}

			if (end < total) {
				lines.push(truncateToWidth(this.theme.fg("dim", `   ↓ 还有 ${total - end} 组`), w));
			}
		}

		const hint = this.grabbed
			? " 移动中：↑/↓ 调整顺序 · Enter 确认放置 · Esc 取消本次移动 · Ctrl+C 放弃退出"
			: this.mode === "pool"
				? " Enter/e 替换网关密钥 · d/Del 删除 · Esc 保存并返回 · Ctrl+C 放弃"
				: " ↑/↓ 选择 · Enter 抓取调序 · a 添加 · e 修改 · d/Del 删除 · c 清空 · Esc 保存并返回 · Ctrl+C 放弃";
		lines.push("", truncateToWidth(this.theme.fg("dim", hint), w), rule);
		return lines;
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesCtrlC(data)) {
			this.onDone({ kind: "cancel" });
			return;
		}
		if (this.grabbed) {
			this.handleGrabInput(data);
			return;
		}
		this.handleBrowseInput(data);
	}

	private handleGrabInput(data: string): void {
		if (matchesUp(this.keybindings, data)) {
			if (this.cursor > 0) {
				this.swap(this.cursor, this.cursor - 1);
				this.cursor -= 1;
				this.recomputeDirty();
				this.tui.requestRender();
			}
			return;
		}
		if (matchesDown(this.keybindings, data)) {
			if (this.cursor < this.rows.length - 1) {
				this.swap(this.cursor, this.cursor + 1);
				this.cursor += 1;
				this.recomputeDirty();
				this.tui.requestRender();
			}
			return;
		}
		if (matchesConfirm(this.keybindings, data)) {
			this.grabbed = false;
			this.beforeGrab = undefined;
			this.tui.requestRender();
			return;
		}
		if (matchesEscape(data)) {
			if (this.beforeGrab) {
				this.rows = this.beforeGrab.rows.map((row) => ({ ...row }));
				this.cursor = this.beforeGrab.cursor;
				this.dirty = this.beforeGrab.dirty;
			}
			this.grabbed = false;
			this.beforeGrab = undefined;
			this.tui.requestRender();
		}
	}

	private handleBrowseInput(data: string): void {
		if (matchesUp(this.keybindings, data)) {
			if (this.cursor > 0) {
				this.cursor -= 1;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesDown(this.keybindings, data)) {
			if (this.cursor < this.rows.length - 1) {
				this.cursor += 1;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesDelete(data)) {
			if (this.rows.length === 0) return;
			const removed = this.rows.splice(this.cursor, 1)[0];
			this.cursor = Math.min(this.cursor, Math.max(0, this.rows.length - 1));
			this.recomputeDirty();
			if (removed) this.statusNote = `已删除 ${removed.masked}（Esc 保存，Ctrl+C 放弃）`;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "a") || matchesKey(data, Key.shift("a"))) {
			this.onDone({ kind: "add", keys: this.currentKeys(), cursor: this.cursor, dirty: this.dirty });
			return;
		}
		if (matchesKey(data, "e") || matchesKey(data, Key.shift("e"))) {
			if (this.rows.length === 0) {
				this.onDone({ kind: "add", keys: [], cursor: 0, dirty: this.dirty });
			} else {
				this.onDone({ kind: "edit", keys: this.currentKeys(), index: this.cursor, dirty: this.dirty });
			}
			return;
		}
		if (matchesKey(data, "c") || matchesKey(data, Key.shift("c"))) {
			if (this.rows.length === 0) return;
			this.rows = [];
			this.cursor = 0;
			this.recomputeDirty();
			this.statusNote = "已清空全部凭据（Esc 保存，Ctrl+C 放弃）";
			this.tui.requestRender();
			return;
		}
		if (matchesConfirm(this.keybindings, data)) {
			if (this.rows.length === 0) {
				this.onDone({ kind: "add", keys: [], cursor: 0, dirty: this.dirty });
				return;
			}
			if (this.mode === "pool" || this.rows.length === 1) {
				this.onDone({ kind: "edit", keys: this.currentKeys(), index: this.cursor, dirty: this.dirty });
				return;
			}
			this.beforeGrab = {
				rows: this.rows.map((row) => ({ ...row })),
				cursor: this.cursor,
				dirty: this.dirty,
			};
			this.grabbed = true;
			this.statusNote = undefined;
			this.tui.requestRender();
			return;
		}
		if (matchesEscape(data)) {
			this.onDone({ kind: "save", keys: this.currentKeys(), changed: this.dirty });
		}
	}

	private currentKeys(): string[] {
		return this.rows.map((row) => row.raw);
	}

	private swap(left: number, right: number): void {
		const temp = this.rows[left]!;
		this.rows[left] = this.rows[right]!;
		this.rows[right] = temp;
	}

	private recomputeDirty(): void {
		this.dirty = !sameStringList(this.initialKeys, this.currentKeys());
	}
}

function buildKeyManagerRows(deps: Deps, instance: ResolvedInstance, keys: readonly string[]): KeyManagerRow[] {
	return keys.map((raw) => {
		const masked = maskedKey(raw);
		const resolved = resolveSecret(raw, deps.env);
		if (!resolved && secretVariables(raw).length > 0) {
			return { raw, masked, status: "变量未设置" };
		}
		if (resolved && instance.keyQuota && deps.source.usage) {
			try {
				const snap = deps.source.usage.snapshotOne(instance.preset.id, resolved, instance.keyQuota);
				const label = snap.exhausted ? "额度已满" : "已用";
				return { raw, masked, status: `${label} ${snap.used + snap.inFlight}/${snap.limit}` };
			} catch {
				return { raw, masked, status: "用量读取失败" };
			}
		}
		return { raw, masked };
	});
}

async function manageKeysCustom(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const initial = loadPanel(deps.source);
	if (!initial.ok) {
		ctx.ui.notify(`读取配置失败：${initial.error}`, "error");
		return;
	}
	const initialInstance = initial.config.instances.find((item) => item.id === id);
	if (initialInstance === undefined) return;

	const initialKeys = [...initialInstance.keys];
	let draftKeys = [...initialInstance.keys];
	let cursor = 0;
	let statusNote: string | undefined;

	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}
		const instance = loaded.config.instances.find((item) => item.id === id);
		if (instance === undefined) return;

		const rows = buildKeyManagerRows(deps, instance, draftKeys);
		const dirty = !sameStringList(initialKeys, draftKeys);
		const outcome = (await ctx.ui.custom<KeyManagerOutcome>((tui, theme, keybindings, done) =>
			new KeyManagerDialog(
				tui,
				theme,
				keybindings,
				{
					instanceId: id,
					mode: instance.mode,
					rows,
					initialKeys,
					cursor,
					dirty,
					statusNote,
				},
				done,
			),
		)) ?? { kind: "cancel" as const };

		if (outcome.kind === "cancel") return;

		if (outcome.kind === "save") {
			if (!outcome.changed) return;
			const message = outcome.keys.length === 0
				? `已清空 ${id} 的全部凭证`
				: `已保存 ${id} 的凭据（当前共 ${outcome.keys.length} 组）`;
			commit(ctx, deps, message, (file) => {
				rawInstance(file, id).keys = outcome.keys;
			});
			return;
		}

		if (outcome.kind === "add") {
			draftKeys = [...outcome.keys];
			cursor = outcome.cursor;
			const prompt = instance.mode === "pool"
				? editCredentialPrompt(instance.preset.id, draftKeys.map(maskedKey).join(", ") || "无", instance.mode)
				: addCredentialPrompt(instance.preset.id);
			const text = await ctx.ui.input(prompt, KEY_PLACEHOLDER[instance.preset.id]);
			if (text === undefined) {
				statusNote = undefined;
				continue;
			}
			const added = uniqueKeys(splitKeys(text));
			if (added.length === 0) {
				statusNote = undefined;
				continue;
			}
			if (instance.mode === "pool") {
				draftKeys = [added[0]!];
				cursor = 0;
				statusNote = "已更新网关凭据（Esc 保存）";
				continue;
			}
			let addedCount = 0;
			for (const key of added) {
				if (!draftKeys.includes(key)) {
					draftKeys.push(key);
					addedCount += 1;
				}
			}
			if (addedCount > 0) {
				cursor = draftKeys.length - 1;
				statusNote = `已添加 ${addedCount} 组凭据（Esc 保存）`;
			} else {
				statusNote = "输入的凭据已存在，未重复添加";
			}
			continue;
		}

		if (outcome.kind === "edit") {
			draftKeys = [...outcome.keys];
			cursor = outcome.index;
			const currentRaw = draftKeys[outcome.index];
			if (currentRaw === undefined) continue;
			const masked = maskedKey(currentRaw);
			// 字面量密钥不回填进输入框，只对环境变量引用回填原变量名。
			const defaultInput = secretVariables(currentRaw).length > 0 ? currentRaw : "";
			const prompt = instance.mode === "pool"
				? editCredentialPrompt(instance.preset.id, masked, instance.mode)
				: `修改第 ${outcome.index + 1} 组凭据（当前：${masked}；留空删除该凭据）`;
			const text = await ctx.ui.input(prompt, defaultInput);
			if (text === undefined) {
				statusNote = undefined;
				continue;
			}
			const parsed = uniqueKeys(splitKeys(text));
			if (parsed.length === 0) {
				draftKeys.splice(outcome.index, 1);
				cursor = Math.min(outcome.index, Math.max(0, draftKeys.length - 1));
				statusNote = `已删除 ${masked}（Esc 保存）`;
				continue;
			}
			if (instance.mode === "pool") {
				draftKeys = [parsed[0]!];
				cursor = 0;
				statusNote = "已更新网关凭据（Esc 保存）";
				continue;
			}
			const next = parsed[0]!;
			const duplicate = draftKeys.findIndex((item, index) => index !== outcome.index && item === next);
			if (duplicate >= 0) {
				draftKeys.splice(outcome.index, 1);
				cursor = Math.min(duplicate, draftKeys.length - 1);
				statusNote = "目标凭据已存在，已合并重复项（Esc 保存）";
			} else {
				draftKeys[outcome.index] = next;
				for (const extra of parsed.slice(1)) {
					if (!draftKeys.includes(extra)) draftKeys.push(extra);
				}
				statusNote = "已更新凭据（Esc 保存）";
			}
		}
	}
}

const MAX_VISIBLE_CHAIN_ROWS = 16;

/** 搜索/抓取优先级可视化排序对话框：Enter 抓取、上下移动、Enter 放下确认、Space 开关参与、Esc 保存退出。 */
export class ChainOrderDialog implements Component {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly kind: ChainKind;
	private readonly defaultItems: ChainOrderItem[];
	private readonly initialIncludedIds: string[];
	private readonly explicit: boolean;
	private readonly onDone: (outcome: ChainOrderOutcome) => void;
	private items: ChainOrderItem[];
	private cursor = 0;
	private grabbed = false;
	private dirty = false;
	private resetToDefault = false;
	private beforeGrab?: {
		items: ChainOrderItem[];
		cursor: number;
		dirty: boolean;
		resetToDefault: boolean;
	};

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingsManager,
		kind: ChainKind,
		state: { items: ChainOrderItem[]; defaultItems: ChainOrderItem[]; explicit: boolean },
		onDone: (outcome: ChainOrderOutcome) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.kind = kind;
		this.items = cloneOrderItems(state.items);
		this.defaultItems = cloneOrderItems(state.defaultItems);
		this.initialIncludedIds = state.items.filter((item) => item.included).map((item) => item.id);
		this.explicit = state.explicit;
		this.onDone = onDone;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const w = Math.max(20, width);
		const rule = this.theme.fg("dim", "─".repeat(w));
		const kindLabel = this.kind === "search" ? "搜索" : "抓取";
		const modeTag = this.resetToDefault ? "默认顺序" : this.explicit || this.dirty ? "自定义顺序" : "默认顺序";
		const dirtyTag = this.dirty ? " · 已修改（Esc 保存）" : "";
		const activeIds = this.items.filter((item) => item.included && item.callable).map((item) => item.id);
		const preview = activeIds.length > 0 ? activeIds.join(" → ") : "（当前无可用实例）";

		const lines: string[] = [
			rule,
			truncateToWidth(this.theme.fg("accent", this.theme.bold(` ${kindLabel}优先级排序（${modeTag}）${dirtyTag}`)), w),
			truncateToWidth(this.theme.fg("dim", ` 生效顺序：${preview}`), w),
			"",
		];

		const total = this.items.length;
		const visible = Math.min(total, MAX_VISIBLE_CHAIN_ROWS);
		let start = 0;
		if (total > visible) {
			start = Math.max(0, Math.min(this.cursor - Math.floor(visible / 2), total - visible));
		}
		const end = start + visible;
		if (start > 0) {
			lines.push(truncateToWidth(this.theme.fg("dim", `   ↑ 还有 ${start} 项`), w));
		}

		for (let index = start; index < end; index += 1) {
			const item = this.items[index]!;
			const selected = index === this.cursor;
			const moving = selected && this.grabbed;
			const pointer = moving ? "↕" : selected ? "❯" : " ";
			const rank = item.included ? `${String(index + 1).padStart(2, " ")}.` : "  -";
			const tag = moving ? "[移动中]" : item.included ? "[启用]" : "[不参与]";
			const extras: string[] = [item.preset, item.mode, item.statusLabel];
			if (item.coolingSeconds > 0) extras.push(`冷却中 ${item.coolingSeconds}s`);
			const rawLine = ` ${pointer} ${rank} ${tag} ${item.id} · ${extras.join(" · ")}`;
			const styled = moving
				? this.theme.fg("warning", this.theme.bold(rawLine))
				: selected
					? this.theme.fg("accent", this.theme.bold(rawLine))
					: !item.included || !item.callable
						? this.theme.fg("dim", rawLine)
						: this.theme.fg("text", rawLine);
			lines.push(truncateToWidth(styled, w));
		}

		if (end < total) {
			lines.push(truncateToWidth(this.theme.fg("dim", `   ↓ 还有 ${total - end} 项`), w));
		}

		const hint = this.grabbed
			? " 移动中：↑/↓ 调整位置 · Enter 确认放置 · Esc 取消本次移动 · Ctrl+C 放弃退出"
			: " ↑/↓ 选择 · Enter 抓取并移动 · Space 开关参与 · r 恢复默认 · Esc 保存并返回 · Ctrl+C 放弃";
		lines.push("", truncateToWidth(this.theme.fg("dim", hint), w), rule);
		return lines;
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesCtrlC(data)) {
			this.onDone({ kind: "cancel" });
			return;
		}
		if (this.items.length === 0) {
			if (matchesEscape(data)) this.finish();
			return;
		}

		if (this.grabbed) {
			this.handleGrabInput(data);
			return;
		}
		this.handleBrowseInput(data);
	}

	private handleGrabInput(data: string): void {
		const includedCount = includedCountOf(this.items);
		if (matchesUp(this.keybindings, data)) {
			if (this.cursor > 0) {
				this.swap(this.cursor, this.cursor - 1);
				this.cursor -= 1;
				this.markCustomDirty();
				this.tui.requestRender();
			}
			return;
		}
		if (matchesDown(this.keybindings, data)) {
			if (this.cursor < includedCount - 1) {
				this.swap(this.cursor, this.cursor + 1);
				this.cursor += 1;
				this.markCustomDirty();
				this.tui.requestRender();
			}
			return;
		}
		if (matchesConfirm(this.keybindings, data)) {
			this.grabbed = false;
			this.beforeGrab = undefined;
			this.tui.requestRender();
			return;
		}
		if (matchesEscape(data)) {
			if (this.beforeGrab) {
				this.items = cloneOrderItems(this.beforeGrab.items);
				this.cursor = this.beforeGrab.cursor;
				this.dirty = this.beforeGrab.dirty;
				this.resetToDefault = this.beforeGrab.resetToDefault;
			}
			this.grabbed = false;
			this.beforeGrab = undefined;
			this.tui.requestRender();
		}
	}

	private handleBrowseInput(data: string): void {
		if (matchesUp(this.keybindings, data)) {
			if (this.cursor > 0) {
				this.cursor -= 1;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesDown(this.keybindings, data)) {
			if (this.cursor < this.items.length - 1) {
				this.cursor += 1;
				this.tui.requestRender();
			}
			return;
		}
		if (matchesConfirm(this.keybindings, data)) {
			this.beforeGrab = {
				items: cloneOrderItems(this.items),
				cursor: this.cursor,
				dirty: this.dirty,
				resetToDefault: this.resetToDefault,
			};
			const current = this.items[this.cursor]!;
			if (!current.included) {
				const target = includedCountOf(this.items);
				const [picked] = this.items.splice(this.cursor, 1);
				picked!.included = true;
				this.items.splice(target, 0, picked!);
				this.cursor = target;
				this.markCustomDirty();
			}
			this.grabbed = true;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, Key.space) || data === " ") {
			this.toggleCurrent();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "r") || matchesKey(data, Key.shift("r"))) {
			this.items = cloneOrderItems(this.defaultItems);
			this.cursor = Math.min(this.cursor, Math.max(0, this.items.length - 1));
			this.resetToDefault = true;
			const defaultIds = this.defaultItems.filter((item) => item.included).map((item) => item.id);
			this.dirty = this.explicit || !sameStringList(this.initialIncludedIds, defaultIds);
			this.tui.requestRender();
			return;
		}
		if (matchesEscape(data)) {
			this.finish();
		}
	}

	private toggleCurrent(): void {
		const includedCount = includedCountOf(this.items);
		const [picked] = this.items.splice(this.cursor, 1);
		if (!picked) return;
		if (picked.included) {
			picked.included = false;
			const target = includedCount - 1;
			this.items.splice(target, 0, picked);
			this.cursor = target;
		} else {
			picked.included = true;
			const target = includedCount;
			this.items.splice(target, 0, picked);
			this.cursor = target;
		}
		this.markCustomDirty();
	}

	private swap(left: number, right: number): void {
		const temp = this.items[left]!;
		this.items[left] = this.items[right]!;
		this.items[right] = temp;
	}

	private markCustomDirty(): void {
		this.resetToDefault = false;
		const currentIds = this.items.filter((item) => item.included).map((item) => item.id);
		this.dirty = !sameStringList(this.initialIncludedIds, currentIds);
	}

	private finish(): void {
		const chain = this.items.filter((item) => item.included).map((item) => item.id);
		this.onDone({
			kind: "save",
			chain,
			resetToDefault: this.resetToDefault,
			changed: this.dirty,
		});
	}
}

async function editChainOrder(ctx: ExtensionCommandContext, deps: Deps, kind: ChainKind): Promise<void> {
	const loaded = loadPanel(deps.source);
	if (!loaded.ok) {
		ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
		return;
	}

	const kindLabel = kind === "search" ? "搜索" : "抓取";
	const field = kind === "search" ? "defaultChain" : "fetchChain";
	const state = buildChainOrderState(loaded.config, kind, loaded.service);
	if (state.items.length === 0) {
		ctx.ui.notify(`当前没有支持${kindLabel}的供应商实例，请先在「${PANEL_CHOICES.providers}」中新建`, "warning");
		return;
	}

	const outcome = ctx.mode === "tui" && typeof ctx.ui.custom === "function"
		? (await ctx.ui.custom<ChainOrderOutcome>((tui, theme, keybindings, done) =>
			new ChainOrderDialog(tui, theme, keybindings, kind, state, done)))
			?? { kind: "cancel" as const }
		: await showChainOrderFallback(ctx, kind, state);

	if (outcome.kind === "cancel") return;
	if (!outcome.changed) return;

	if (outcome.resetToDefault) {
		commit(ctx, deps, `已恢复${kindLabel}优先级为默认顺序`, (file) => {
			delete file[field];
		});
		return;
	}

	const summary = outcome.chain.join(" → ") || "（空）";
	commit(ctx, deps, `已保存${kindLabel}优先级：${summary}`, (file) => {
		file[field] = outcome.chain;
	});
}

async function showChainOrderFallback(
	ctx: ExtensionCommandContext,
	kind: ChainKind,
	state: { items: ChainOrderItem[]; defaultItems: ChainOrderItem[]; explicit: boolean },
): Promise<ChainOrderOutcome> {
	const kindLabel = kind === "search" ? "搜索" : "抓取";
	const initialIds = state.items.filter((item) => item.included).map((item) => item.id);
	let items = cloneOrderItems(state.items);
	let resetToDefault = false;
	let dirty = false;

	for (;;) {
		const rows = items.map((item, index) => {
			const rank = item.included ? `#${index + 1}` : "未参与";
			return {
				index,
				label: `${rank} · ${item.id}（${item.preset} · ${item.statusLabel}）`,
			};
		});
		const choices = [
			...rows.map((row) => row.label),
			PANEL_CHOICES.chainRestoreDefault,
			PANEL_CHOICES.chainSave,
			PANEL_CHOICES.back,
		];
		const picked = await ctx.ui.select(`${kindLabel}优先级排序`, choices);
		if (picked === undefined || picked === PANEL_CHOICES.back) return { kind: "cancel" };
		if (picked === PANEL_CHOICES.chainSave) {
			return {
				kind: "save",
				chain: items.filter((item) => item.included).map((item) => item.id),
				resetToDefault,
				changed: dirty,
			};
		}
		if (picked === PANEL_CHOICES.chainRestoreDefault) {
			items = cloneOrderItems(state.defaultItems);
			resetToDefault = true;
			const defaultIds = state.defaultItems.filter((item) => item.included).map((item) => item.id);
			dirty = state.explicit || !sameStringList(initialIds, defaultIds);
			continue;
		}

		const row = rows.find((entry) => entry.label === picked);
		if (!row) continue;
		const item = items[row.index]!;
		const includedCount = includedCountOf(items);
		const actions: string[] = [];
		if (item.included && row.index > 0) actions.push(PANEL_CHOICES.chainMoveUp);
		if (item.included && row.index < includedCount - 1) actions.push(PANEL_CHOICES.chainMoveDown);
		actions.push(PANEL_CHOICES.chainToggle, PANEL_CHOICES.back);
		const action = await ctx.ui.select(`调整 ${item.id}`, actions);
		if (action === PANEL_CHOICES.chainMoveUp && row.index > 0) {
			[items[row.index - 1], items[row.index]] = [items[row.index]!, items[row.index - 1]!];
			resetToDefault = false;
			dirty = !sameStringList(initialIds, items.filter((entry) => entry.included).map((entry) => entry.id));
		} else if (action === PANEL_CHOICES.chainMoveDown && row.index < includedCount - 1) {
			[items[row.index], items[row.index + 1]] = [items[row.index + 1]!, items[row.index]!];
			resetToDefault = false;
			dirty = !sameStringList(initialIds, items.filter((entry) => entry.included).map((entry) => entry.id));
		} else if (action === PANEL_CHOICES.chainToggle) {
			const [removed] = items.splice(row.index, 1);
			if (removed) {
				if (removed.included) {
					removed.included = false;
					items.splice(includedCount - 1, 0, removed);
				} else {
					removed.included = true;
					items.splice(includedCount, 0, removed);
				}
				resetToDefault = false;
				dirty = !sameStringList(initialIds, items.filter((entry) => entry.included).map((entry) => entry.id));
			}
		}
	}
}

/** 生成全局配置子菜单各条目文案，供面板展示与测试定位。 */
export function globalSettingLabels(config: LoadedConfig): {
	failoverEnabled: string;
	maxAttempts: string;
	cooldownSeconds: string;
	retrySameInstance: string;
	timeoutMs: string;
	crawlTimeoutMs: string;
	timeoutFailover: string;
	invalidRequestFailover: string;
} {
	const { failover, limits } = config;
	const timeoutOn = failover.on.includes("timeout");
	const invalidOn = failover.on.includes("invalidRequest");
	return {
		failoverEnabled: `故障切换开关：${failover.enabled ? "已开启" : "已关闭"}`,
		maxAttempts: `最大尝试次数：${failover.maxAttempts === undefined ? "不限（尝试完可用链）" : `${failover.maxAttempts} 次`}`,
		cooldownSeconds: `全局默认冷却时长：${failover.cooldownSeconds === 0 ? "0s（全局不冷却）" : `${failover.cooldownSeconds}s`}`,
		retrySameInstance: `全局同实例重试次数：${failover.retrySameInstance} 次`,
		timeoutMs: `请求超时：${formatTimeoutLabel(limits.timeoutMs)}`,
		crawlTimeoutMs: `站点地图/长抓取超时：${formatTimeoutLabel(limits.crawlTimeoutMs)}`,
		timeoutFailover: `超时自动切换：${timeoutOn ? "已开启" : "已关闭"}`,
		invalidRequestFailover: `上游 4xx 自动切换：${invalidOn ? "已开启" : "已关闭"}`,
	};
}

function failoverSection(file: ConfigFile): Record<string, unknown> {
	if (!isRecord(file.failover)) file.failover = {};
	return file.failover as Record<string, unknown>;
}

function limitsSection(file: ConfigFile): Record<string, unknown> {
	if (!isRecord(file.limits)) file.limits = {};
	return file.limits as Record<string, unknown>;
}

function toggleFailoverClass(file: ConfigFile, loaded: LoadedConfig, targetClass: ErrorClass, enable: boolean): void {
	const raw = failoverSection(file);
	const on = loaded.failover.on.filter((item) => item !== targetClass);
	const stopOn = loaded.failover.stopOn.filter((item) => item !== targetClass);
	if (enable) on.push(targetClass);
	else stopOn.push(targetClass);
	raw.on = on;
	raw.stopOn = stopOn;
}

/** 全局策略配置二级面板：故障切换开关、尝试上限、全局冷却时长、重试次数、超时与错误类切换规则。 */
async function manageGlobalSettings(ctx: ExtensionCommandContext, deps: Deps): Promise<void> {
	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}
		const { failover, limits } = loaded.config;
		const labels = globalSettingLabels(loaded.config);
		const choices = [
			labels.failoverEnabled,
			labels.maxAttempts,
			labels.cooldownSeconds,
			labels.retrySameInstance,
			labels.timeoutMs,
			labels.crawlTimeoutMs,
			labels.timeoutFailover,
			labels.invalidRequestFailover,
			PANEL_CHOICES.globalReset,
			PANEL_CHOICES.back,
		];

		const choice = await ctx.ui.select(`全局配置（${deps.source.configPath}）`, choices);
		if (choice === undefined || choice === PANEL_CHOICES.back) return;

		if (choice === labels.failoverEnabled) {
			const picked = await ctx.ui.select(`故障切换开关（当前：${failover.enabled ? "已开启" : "已关闭"}）`, [
				PANEL_CHOICES.enable,
				PANEL_CHOICES.disable,
			]);
			if (picked === undefined) continue;
			commit(ctx, deps, `已${picked === PANEL_CHOICES.enable ? "开启" : "关闭"}全局故障切换`, (file) => {
				failoverSection(file).enabled = picked === PANEL_CHOICES.enable;
			});
			continue;
		}

		if (choice === labels.maxAttempts) {
			const text = await ctx.ui.input(
				`单次调用最大尝试实例数（正整数；留空表示不限，尝试完可用链；冷却/本地配额跳过不计入）\n当前：${failover.maxAttempts === undefined ? "不限" : `${failover.maxAttempts} 次`}`,
				failover.maxAttempts === undefined ? "" : String(failover.maxAttempts),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, "已将最大尝试次数设为不限（尝试完可用链）", (file) => {
					if (isRecord(file.failover)) delete file.failover.maxAttempts;
				});
				continue;
			}
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 1) {
				ctx.ui.notify("最大尝试次数必须是不小于 1 的整数", "error");
				continue;
			}
			commit(ctx, deps, `已更新最大尝试次数为 ${parsed} 次`, (file) => {
				failoverSection(file).maxAttempts = parsed;
			});
			continue;
		}

		if (choice === labels.cooldownSeconds) {
			const text = await ctx.ui.input(
				`全局默认冷却时长（秒，0–86400；0 表示全局不冷却，默认 ${DEFAULT_FAILOVER.cooldownSeconds}s）\n实例未单独配置冷却时长时继承此值`,
				String(failover.cooldownSeconds),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已恢复全局默认冷却时长为 ${DEFAULT_FAILOVER.cooldownSeconds} 秒`, (file) => {
					if (isRecord(file.failover)) delete file.failover.cooldownSeconds;
				});
				continue;
			}
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 0 || parsed > 86_400) {
				ctx.ui.notify("冷却时长必须是 0 到 86400 的整数秒", "error");
				continue;
			}
			const note = parsed === 0 ? "已关闭全局默认冷却" : `已更新全局默认冷却时长为 ${parsed} 秒`;
			commit(ctx, deps, note, (file) => {
				failoverSection(file).cooldownSeconds = parsed;
			});
			continue;
		}

		if (choice === labels.retrySameInstance) {
			const text = await ctx.ui.input(
				`全局同实例重试次数（非负整数，默认 0；用于 5xx/网络失败；单个实例可在编辑页覆盖）\n当前：${failover.retrySameInstance} 次`,
				String(failover.retrySameInstance),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, "已恢复全局同实例重试次数为 0", (file) => {
					if (isRecord(file.failover)) delete file.failover.retrySameInstance;
				});
				continue;
			}
			const parsed = Number(trimmed);
			if (!Number.isInteger(parsed) || parsed < 0) {
				ctx.ui.notify("重试次数必须是不小于 0 的整数", "error");
				continue;
			}
			commit(ctx, deps, `已更新全局同实例重试次数为 ${parsed} 次`, (file) => {
				failoverSection(file).retrySameInstance = parsed;
			});
			continue;
		}

		if (choice === labels.timeoutMs) {
			const text = await ctx.ui.input(
				`搜索与抓取请求超时（默认 ${formatTimeoutLabel(DEFAULT_LIMITS.timeoutMs)}；支持输入 30s 或 30000 毫秒）`,
				formatTimeoutLabel(limits.timeoutMs),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已恢复请求超时为默认 ${formatTimeoutLabel(DEFAULT_LIMITS.timeoutMs)}`, (file) => {
					if (isRecord(file.limits)) delete file.limits.timeoutMs;
				});
				continue;
			}
			const parsed = parseTimeoutMs(trimmed);
			if (parsed === undefined) {
				ctx.ui.notify("超时时间必须是正整数毫秒，或类似 30s 的正秒数", "error");
				continue;
			}
			commit(ctx, deps, `已更新请求超时为 ${formatTimeoutLabel(parsed)}`, (file) => {
				limitsSection(file).timeoutMs = parsed;
			});
			continue;
		}

		if (choice === labels.crawlTimeoutMs) {
			const text = await ctx.ui.input(
				`站点地图与长抓取超时（默认 ${formatTimeoutLabel(DEFAULT_LIMITS.crawlTimeoutMs)}；支持输入 90s 或 90000 毫秒）`,
				formatTimeoutLabel(limits.crawlTimeoutMs),
			);
			if (text === undefined) continue;
			const trimmed = text.trim();
			if (!trimmed) {
				commit(ctx, deps, `已恢复长抓取超时为默认 ${formatTimeoutLabel(DEFAULT_LIMITS.crawlTimeoutMs)}`, (file) => {
					if (isRecord(file.limits)) delete file.limits.crawlTimeoutMs;
				});
				continue;
			}
			const parsed = parseTimeoutMs(trimmed);
			if (parsed === undefined) {
				ctx.ui.notify("超时时间必须是正整数毫秒，或类似 90s 的正秒数", "error");
				continue;
			}
			commit(ctx, deps, `已更新长抓取超时为 ${formatTimeoutLabel(parsed)}`, (file) => {
				limitsSection(file).crawlTimeoutMs = parsed;
			});
			continue;
		}

		if (choice === labels.timeoutFailover) {
			const current = failover.on.includes("timeout");
			const picked = await ctx.ui.select(`请求超时后自动切换到下一供应商（当前：${current ? "已开启" : "已关闭"}）`, [
				PANEL_CHOICES.enable,
				PANEL_CHOICES.disable,
			]);
			if (picked === undefined) continue;
			const enable = picked === PANEL_CHOICES.enable;
			commit(ctx, deps, `已${enable ? "开启" : "关闭"}超时自动切换`, (file) => {
				toggleFailoverClass(file, loaded.config, "timeout", enable);
			});
			continue;
		}

		if (choice === labels.invalidRequestFailover) {
			const current = failover.on.includes("invalidRequest");
			const picked = await ctx.ui.select(`上游返回 4xx 后自动切换到下一供应商（当前：${current ? "已开启" : "已关闭"}）`, [
				PANEL_CHOICES.enable,
				PANEL_CHOICES.disable,
			]);
			if (picked === undefined) continue;
			const enable = picked === PANEL_CHOICES.enable;
			commit(ctx, deps, `已${enable ? "开启" : "关闭"}上游 4xx 自动切换`, (file) => {
				toggleFailoverClass(file, loaded.config, "invalidRequest", enable);
			});
			continue;
		}

		if (choice === PANEL_CHOICES.globalReset) {
			const confirmed = await ctx.ui.confirm("恢复默认全局配置？", "将清除配置文件中的 failover 和 limits 自定义项，恢复插件默认值。");
			if (!confirmed) continue;
			commit(ctx, deps, "已恢复默认全局配置", (file) => {
				delete file.failover;
				delete file.limits;
			});
		}
	}
}

/** 凭证输入：逗号、空格或换行分隔。 */
function splitKeys(text: string): string[] {
	return text
		.split(/[\s,]+/)
		.map((item) => item.trim())
		.filter(Boolean);
}

/** instances 数组；字段存在但不是数组时报错，避免覆盖用户数据。 */
function instanceList(file: ConfigFile): unknown[] {
	if (file.instances === undefined) file.instances = [];
	if (!Array.isArray(file.instances)) throw new Error("instances 必须是数组");
	return file.instances;
}

function findRawInstance(file: ConfigFile, id: string): Record<string, unknown> | undefined {
	if (!Array.isArray(file.instances)) return undefined;
	const found = file.instances.find((item) => isRecord(item) && item.id === id);
	return isRecord(found) ? found : undefined;
}

function rawInstance(file: ConfigFile, id: string): Record<string, unknown> {
	const found = instanceList(file).find((item) => isRecord(item) && item.id === id);
	if (!isRecord(found)) throw new Error(`实例不存在：${id}`);
	return found;
}

/** 删实例并清理显式链里的引用；删到空时保留合法的空配置。 */
function removeInstanceFrom(file: ConfigFile, id: string): void {
	const list = instanceList(file);
	const index = list.findIndex((item) => isRecord(item) && item.id === id);
	if (index < 0) throw new Error(`实例不存在：${id}`);
	list.splice(index, 1);
	for (const field of ["defaultChain", "fetchChain"] as const) {
		const chain = file[field];
		if (Array.isArray(chain)) file[field] = chain.filter((item) => item !== id);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function clip(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 秒级与毫秒级的时长写法。 */
function formatDuration(elapsedMs: number): string {
	return elapsedMs < 1_000 ? `${elapsedMs} ms` : `${(elapsedMs / 1_000).toFixed(1)} s`;
}
