import { randomBytes } from "node:crypto";
import type { ExtensionCommandContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Container, hyperlink, Input, Spacer, Text, type Component, type TUI } from "@earendil-works/pi-tui";
import { DEFAULT_XAI_MODEL } from "./adapters/xai.ts";
import {
	instanceUnavailableReason,
	callableInstance,
	type ConfigFile,
	type ConfigStore,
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
import { isPresetId, PRESETS, type PresetId } from "./presets.ts";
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
	enabled: "启用或禁用",
	enable: "启用",
	disable: "禁用",
	cfAuthOAuth: "Cloudflare OAuth 浏览器授权登录（推荐，自动回填 Account ID）",
	cfAuthApiToken: "手动填写 API Token",
	cfOAuthLogin: "Cloudflare OAuth 登录",
	cfOAuthRelogin: "重新登录 Cloudflare OAuth",
	cfOAuthLogout: "退出 Cloudflare OAuth",
} as const;

const PANEL_TITLE = "搜索实例";

const TEST_QUERY = "pi coding agent";

const TEST_FETCH_URL = "https://example.com/";

const MODES: readonly InstanceMode[] = ["sdk", "pool", "proxy"];

/** 新建实例时凭证输入框的占位提示，只给变量名，不预填真实值。 */
const KEY_PLACEHOLDER: Readonly<Record<PresetId, string>> = {
	tavily: "${TAVILY_API_KEY}",
	exa: "${EXA_API_KEY}",
	firecrawl: "${FIRECRAWL_API_KEY}",
	deepseek: "${DEEPSEEK_API_KEY}",
	xai: "${XAI_API_KEY}",
	cloudflare: "${CF_API_TOKEN}",
	anysearch: "anysearch 可匿名，留空即可",
	tencent: "${TENCENTCLOUD_WSA_APIKEY}",
};

/** 面板里显示的一行。 */
export interface InstanceRow {
	id: string;
	/** 一行摘要，凭证已打码。 */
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

/** 面板列表：每个实例一行，带状态、打码后的凭证、冷却与上次错误。 */
export function instanceRows(
	source: PanelSource,
	config: LoadedConfig,
	service?: PanelService,
): InstanceRow[] {
	return config.instances.map((instance) => ({
		id: instance.id,
		label: rowLabel(source, instance, service),
	}));
}

/** /search 无参数时打开面板：列出实例、新建、编辑、删除、测试连接。 */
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

		const rows = instanceRows(deps.source, loaded.config, loaded.service);
		const title = `${PANEL_TITLE}（${deps.source.configPath}）`;
		const choices = [...rows.map((row) => row.label), PANEL_CHOICES.create, PANEL_CHOICES.exit];
		const choice = await ctx.ui.select(title, choices);
		if (choice === undefined || choice === PANEL_CHOICES.exit) return;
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

function rowLabel(source: PanelSource, instance: ResolvedInstance, service?: PanelService): string {
	const parts: string[] = [instance.id, instance.preset.id, instance.mode, stateOf(instance)];

	const masked = instance.keys.map(maskedKey);
	if (masked.length > 0) {
		parts.push(`凭证 ${masked.join(", ")}`);
	} else if (instance.usesCloudflareOAuth && instanceOAuthToken(source, instance.id)) {
		parts.push("OAuth 已登录");
	}

	const quota = formatInstanceQuotaSummary(source.usage, instance, source.env);
	if (quota) parts.push(quota);

	const cooling = service?.poolState(instance.id).filter((state) => state.cooling) ?? [];
	if (cooling.length > 0) {
		const seconds = Math.max(...cooling.map((state) => state.cooldownSecondsLeft));
		parts.push(`冷却中 ${seconds}s`);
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
	const loaded = loadPanel(deps.source);
	if (!loaded.ok) {
		ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
		return;
	}
	const instance = loaded.config.instances.find((item) => item.id === id);
	if (instance === undefined) return;

	const masked = instance.keys.map(maskedKey).join(", ") || (instance.usesCloudflareOAuth ? "OAuth" : "无");
	const fields = [
		PANEL_CHOICES.keys,
		PANEL_CHOICES.keyQuota,
		PANEL_CHOICES.baseUrl,
		...(instance.preset.requiresAccountId ? [PANEL_CHOICES.accountId] : []),
		...(instance.preset.id === "xai" ? [PANEL_CHOICES.model, PANEL_CHOICES.xSearch] : []),
		PANEL_CHOICES.enabled,
		PANEL_CHOICES.back,
	];
	const field = await ctx.ui.select(`实例 ${id} · 凭证 ${masked}`, fields);
	if (field === undefined || field === PANEL_CHOICES.back) return;

	if (field === PANEL_CHOICES.keys) {
		await manageKeys(ctx, deps, id);
		return;
	}

	if (field === PANEL_CHOICES.keyQuota) {
		await manageKeyQuota(ctx, deps, id);
		return;
	}

	if (field === PANEL_CHOICES.model) {
		const current = instance.model ?? `${DEFAULT_XAI_MODEL}（默认）`;
		const text = await ctx.ui.input(
			`xAI 模型名（当前：${current}；留空恢复默认 ${DEFAULT_XAI_MODEL}）`,
			instance.model ?? DEFAULT_XAI_MODEL,
		);
		if (text === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的模型`, (file) => {
			const raw = rawInstance(file, id);
			const value = text.trim();
			if (value) raw.model = value;
			else delete raw.model;
		});
		return;
	}

	if (field === PANEL_CHOICES.baseUrl) {
		const text = await ctx.ui.input(
			baseUrlPrompt(instance.preset.id, "edit", instance.mode, instance.baseUrl),
			instance.baseUrl,
		);
		if (text === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的 baseUrl`, (file) => {
			const raw = rawInstance(file, id);
			const value = text.trim();
			if (value) raw.baseUrl = value;
			else delete raw.baseUrl;
		});
		return;
	}

	if (field === PANEL_CHOICES.accountId) {
		const text = await ctx.ui.input("新 accountId（支持变量引用；留空表示未绑定账号）", instance.accountIdSetting ?? "");
		if (text === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的 accountId`, (file) => {
			const raw = rawInstance(file, id);
			const value = text.trim();
			if (value) raw.accountId = value;
			else delete raw.accountId;
			delete raw.oauthBackfilledAccountId;
		});
		return;
	}

	if (field === PANEL_CHOICES.xSearch) {
		const current = instance.xSearch ? "开启" : "关闭";
		const choice = await ctx.ui.select(`实例 ${id} x_search 当前${current}`, [
			PANEL_CHOICES.xSearchOn,
			PANEL_CHOICES.xSearchOff,
		]);
		if (choice === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的 x_search 开关`, (file) => {
			rawInstance(file, id).xSearch = choice === PANEL_CHOICES.xSearchOn;
		});
	}

	if (field === PANEL_CHOICES.enabled) {
		const current = instance.enabled ? "已启用" : "已禁用";
		const choice = await ctx.ui.select(`实例 ${id} 当前${current}`, [
			PANEL_CHOICES.enable,
			PANEL_CHOICES.disable,
		]);
		if (choice === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的启用状态`, (file) => {
			rawInstance(file, id).enabled = choice === PANEL_CHOICES.enable;
		});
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

/** 编辑页凭据管理：sdk/proxy 支持添加、逐条移除、替换与清空；pool 模式支持替换与清空。 */
async function manageKeys(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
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
