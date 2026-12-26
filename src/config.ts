import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { parse, stringify } from "comment-json";
import { FETCH_FORMATS, type FetchOutputFormat } from "./adapters/types.ts";
import { assertBaseUrl } from "./base-url.ts";
import { parseQuotaPeriod, type KeyQuotaConfig } from "./key-quota.ts";
import { resolveSecret, secretVariables } from "./secrets.ts";
import { CLOUDFLARE_TOOL_PATHS, PRESETS, isPresetId, type AuthSetting, type AuthType, type ChainKind, type Preset } from "./presets.ts";
import { withSiblingSqliteLock } from "./oauth-lock.ts";

export type InstanceMode = "sdk" | "pool" | "proxy";

export type InstanceStatus = "ready" | "partial" | "unconfigured";

export type ToolOperation = "search" | "map" | FetchOutputFormat;

export const ERROR_CLASSES = [
	"auth",
	"quota",
	"rateLimit",
	"server",
	"network",
	"timeout",
	"invalidRequest",
	"aborted",
] as const;

export type ErrorClass = (typeof ERROR_CLASSES)[number];

export interface Limits {
	maxResults: number;
	maxPages: number;
	timeoutMs: number;
	crawlTimeoutMs: number;
}

export interface FailoverConfig {
	enabled: boolean;
	on: ErrorClass[];
	stopOn: ErrorClass[];
	/** 单次调用最多尝试的实例数；省略表示尝试完当前可用链。 */
	maxAttempts?: number;
	retrySameInstance: number;
	/** 全局默认冷却秒数；0 表示默认不冷却，实例未单独设置时继承此值。 */
	cooldownSeconds: number;
}

export interface CloudflareOAuthConfig {
	clientId: string;
	redirectUri: string;
	authorizeUrl: string;
	tokenUrl: string;
	scopes: string;
}

/** 实例配置解析后的形态：地址已规范化，凭据保持原值，请求前才插值。 */
export interface ResolvedInstance {
	id: string;
	preset: Preset;
	mode: InstanceMode;
	baseUrl: string;
	keys: string[];
	auth: AuthSetting;
	usesCloudflareOAuth: boolean;
	/** 用户配置的账号绑定，保留未解析的变量引用。 */
	accountIdSetting?: string;
	/** 请求路径随实际 OAuth 令牌的账号变化。 */
	accountIdFromOAuth: boolean;
	accountId?: string;
	/** 模型名，仅 xai 这类按模型调用的供应商使用。 */
	model?: string;
	/** 仅 xai 实例使用：固定是否把 x_search 加入工具列表，与 quality 无关。 */
	xSearch: boolean;
	paths: Record<string, string>;
	concurrency: number;
	/** 实例冷却秒数；0 表示不冷却，省略时继承全局 failover.cooldownSeconds。 */
	cooldownSeconds: number;
	/** 实例级同实例重试次数；省略时继承全局 failover.retrySameInstance。 */
	retrySameInstance?: number;
	/** 实例级请求超时（毫秒）；省略时继承全局 limits.timeoutMs。 */
	timeoutMs?: number;
	enabled: boolean;
	failover: boolean;
	priority?: number;
	userAgent?: string;
	/** 按密钥的调用次数硬限额；未配置时继承供应商默认限额，显式 false/null 关闭。 */
	keyQuota?: KeyQuotaConfig;
	missingAccountFor: ("search" | FetchOutputFormat)[];
	status: InstanceStatus;
	warnings: string[];
}

export interface ConfigFile {
	instances?: unknown;
	defaultChain?: unknown;
	fetchChain?: unknown;
	limits?: unknown;
	failover?: unknown;
	cloudflareOAuth?: unknown;
	userAgent?: unknown;
	[key: string]: unknown;
}

/** Cloudflare OAuth 令牌摘要；存在时允许免静态 key 的 cloudflare sdk 实例就绪。 */
export interface CloudflareOAuthTokenSummary {
	accountId?: string;
}

/** 回填 Cloudflare accountId 时的可选筛选条件。 */
export interface BackfillCloudflareOptions {
	/** 仅回填指定实例；未传时匹配所有使用 OAuth 的实例。 */
	instanceId?: string;
}

/** 解析配置时的运行时上下文，保持 resolveConfig 纯函数且便于测试隔离。 */
export interface ResolveConfigOptions {
	/** 按实例 ID 索引的 Cloudflare OAuth 令牌摘要。 */
	cloudflareOAuthTokens?: Readonly<Record<string, CloudflareOAuthTokenSummary>>;
	/** 读取凭据失败的实例，undefined 表示整个目录或旧授权迁移失败。 */
	cloudflareOAuthReadFailures?: ReadonlySet<string | undefined>;
}

export interface LoadedConfig {
	file: ConfigFile;
	instances: ResolvedInstance[];
	searchChain: string[];
	fetchChain: string[];
	limits: Limits;
	failover: FailoverConfig;
	cloudflareOAuth: CloudflareOAuthConfig;
	userAgent?: string;
	warnings: string[];
}

const CLOUDFLARE_OPERATIONS = ["search", ...FETCH_FORMATS] as const;

const MODES: readonly InstanceMode[] = ["sdk", "pool", "proxy"];

const AUTH_TYPES: readonly AuthType[] = ["bearer", "header", "query", "body", "none"];

export const DEFAULT_LIMITS: Limits = {
	maxResults: 20,
	maxPages: 3,
	timeoutMs: 20_000,
	crawlTimeoutMs: 90_000,
};

export const DEFAULT_FAILOVER: FailoverConfig = {
	enabled: true,
	on: ["auth", "quota", "rateLimit", "server", "network", "timeout", "invalidRequest"],
	stopOn: ["aborted"],
	maxAttempts: undefined,
	retrySameInstance: 0,
	cooldownSeconds: 600,
};

const DEFAULT_CLOUDFLARE_OAUTH: CloudflareOAuthConfig = {
	clientId: "9f211403f438578c72d299494764ff22",
	redirectUri: "https://browser-run.alxy.app/callback",
	authorizeUrl: "https://dash.cloudflare.com/oauth2/auth",
	tokenUrl: "https://dash.cloudflare.com/oauth2/token",
	scopes: "browser-rendering.write account-settings.read offline_access",
};

function invalid(message: string): never {
	throw new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown, label: string): Record<string, unknown> {
	if (!isRecord(value)) invalid(`${label} 必须是对象`);
	return value;
}

function optionalRecord(value: unknown, label: string): Record<string, unknown> {
	if (value === undefined) return {};
	return record(value, label);
}

/** 允许空字符串：表示不带标识的 User-Agent；fetch 无法省略该头，实际发送空值。 */
function stringValue(value: unknown, label: string): string {
	if (typeof value !== "string") invalid(`${label} 必须是字符串`);
	return value;
}

function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim()) invalid(`${label} 必须是非空字符串`);
	return value;
}

function integerInRange(value: unknown, label: string, min: number, max: number, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		invalid(`${label} 必须是 ${min} 到 ${max} 的整数`);
	}
	return value;
}

function integerAtLeast(value: unknown, label: string, min: number, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
		invalid(`${label} 必须是不小于 ${min} 的整数`);
	}
	return value;
}

function booleanValue(value: unknown, label: string, fallback: boolean): boolean {
	if (value === undefined) return fallback;
	if (typeof value !== "boolean") invalid(`${label} 必须是布尔值`);
	return value;
}

function keyList(value: unknown, label: string, warnings: string[], mode: InstanceMode): string[] {
	if (value === undefined) return [];
	if (!Array.isArray(value)) invalid(`${label}.keys 必须是字符串数组`);
	const keys = Array.from(value, (item, index) => requiredString(item, `${label}.keys[${index}]`));
	if (mode === "pool" && keys.length > 1) {
		warnings.push(`pool 模式只用一个凭证，已忽略后 ${keys.length - 1} 个`);
		return keys.slice(0, 1);
	}
	return keys;
}

function resolveAuth(value: unknown, preset: Preset, label: string, keys: readonly string[]): AuthSetting {
	if (value === undefined) {
		if (preset.id === "anysearch" && keys.length === 0) return { type: "none" };
		return { ...preset.auth };
	}
	const raw = record(value, `${label}.auth`);
	const type = raw.type === undefined ? preset.auth.type : requiredString(raw.type, `${label}.auth.type`);
	if (!(AUTH_TYPES as readonly string[]).includes(type)) {
		invalid(`${label}.auth.type 未知鉴权类型：${type}`);
	}
	if (type === "bearer" || type === "none") return { type: type as AuthType };
	const name = raw.name === undefined ? preset.auth.name : requiredString(raw.name, `${label}.auth.name`);
	if (!name) invalid(`${label}.auth.name 在 ${type} 类型下必填`);
	return { type: type as AuthType, name };
}

function resolvePaths(value: unknown, preset: Preset, label: string): Record<string, string> {
	const paths = { ...preset.paths };
	if (value === undefined) return paths;
	const raw = record(value, `${label}.paths`);
	for (const [key, item] of Object.entries(raw)) {
		const path = requiredString(item, `${label}.paths.${key}`);
		if (!path.startsWith("/")) invalid(`${label}.paths.${key} 必须以 / 开头`);
		paths[key] = path;
	}
	return paths;
}

function resolveMode(value: unknown, label: string): InstanceMode {
	if (value === undefined) return "sdk";
	const mode = requiredString(value, `${label}.mode`);
	if (!(MODES as readonly string[]).includes(mode)) invalid(`${label}.mode 未知模式：${mode}`);
	return mode as InstanceMode;
}

function resolveKeyQuota(value: unknown, preset: Preset, label: string): KeyQuotaConfig | undefined {
	if (value === undefined) {
		return preset.defaultKeyQuota ? { ...preset.defaultKeyQuota } : undefined;
	}
	if (value === false || value === null) return undefined;
	const raw = record(value, `${label}.keyQuota`);
	const fallbackLimit = preset.defaultKeyQuota?.limit;
	const limit = raw.limit === undefined
		? fallbackLimit !== undefined
			? fallbackLimit
			: invalid(`${label}.keyQuota.limit 必须是不小于 1 的整数`)
		: integerAtLeast(raw.limit, `${label}.keyQuota.limit`, 1, 1);
	const rawPeriod = raw.period === undefined
		? (preset.defaultKeyQuota?.period ?? "month")
		: requiredString(raw.period, `${label}.keyQuota.period`);
	const parsed = parseQuotaPeriod(rawPeriod);
	if (!parsed) {
		invalid(
			`${label}.keyQuota.period 不支持的周期：${rawPeriod}（支持 day、week、month、year，或固定时长如 24h、7d、30d、2w）`,
		);
	}
	return { limit, period: parsed.canonical };
}

function missingVariables(keys: string[], env: NodeJS.ProcessEnv): string[] {
	const names = new Set<string>();
	for (const key of keys) {
		for (const name of secretVariables(key)) {
			if (!env[name]) names.add(name);
		}
	}
	return [...names];
}

function resolveInstance(
	value: unknown,
	index: number,
	env: NodeJS.ProcessEnv,
	defaultCooldownSeconds: number,
	options?: ResolveConfigOptions,
): ResolvedInstance {
	const label = `instances[${index}]`;
	const raw = record(value, label);
	const id = requiredString(raw.id, `${label}.id`);
	if (!/^[A-Za-z0-9_-]+$/.test(id)) invalid(`${label}.id 只能包含字母、数字、下划线和短横线：${id}`);
	const presetId = requiredString(raw.preset, `${label}.preset`);
	if (!isPresetId(presetId)) invalid(`${label}.preset 未知供应商预设：${presetId}`);
	const preset = PRESETS[presetId];
	const mode = resolveMode(raw.mode, label);
	const explicitBase = raw.baseUrl === undefined ? undefined : requiredString(raw.baseUrl, `${label}.baseUrl`);
	if (explicitBase === undefined && mode !== "sdk") invalid(`${label}.baseUrl 在 ${mode} 模式下必填`);
	const baseUrl = explicitBase === undefined ? preset.baseUrl : assertBaseUrl(explicitBase, `${label}.baseUrl`);
	const warnings: string[] = [];
	const keys = keyList(raw.keys, label, warnings, mode);
	const auth = resolveAuth(raw.auth, preset, label, keys);
	const resolvedKeys = keys.filter((key) => resolveSecret(key, env) !== undefined);
	const enabled = booleanValue(raw.enabled, `${label}.enabled`, true);
	const usesCloudflareOAuth = enabled && preset.id === "cloudflare" && mode === "sdk"
		&& auth.type === "bearer" && keys.length === 0;
	const tokens = options?.cloudflareOAuthTokens;
	const oauthToken = usesCloudflareOAuth && tokens && Object.hasOwn(tokens, id) ? tokens[id] : undefined;
	let status: InstanceStatus = "ready";
	if (auth.type === "none" && keys.length === 0) {
		status = "ready";
	} else if (oauthToken) {
		status = "ready";
	} else if (resolvedKeys.length === 0) {
		status = "unconfigured";
		const missing = missingVariables(keys, env);
		if (usesCloudflareOAuth) {
			const failures = options?.cloudflareOAuthReadFailures;
			warnings.push(failures?.has(id) || failures?.has(undefined)
				? "Cloudflare OAuth 凭据暂不可用，详见 /search status"
				: "未配置 API Token，也未登录 Cloudflare OAuth（在 /search 登录）");
		} else {
			warnings.push(missing.length ? `凭证变量未设置：${missing.join(", ")}` : "没有可用凭证");
		}
	}

	const paths = resolvePaths(raw.paths, preset, label);
	const accountIdSetting = raw.accountId === undefined ? undefined : stringValue(raw.accountId, `${label}.accountId`).trim();
	const managed = !!accountIdSetting && raw.oauthBackfilledAccountId === accountIdSetting && !secretVariables(accountIdSetting).length;
	const accountIdFromOAuth = usesCloudflareOAuth && (!accountIdSetting || managed);
	const binding = accountIdFromOAuth && oauthToken ? oauthToken.accountId : resolveSecret(accountIdSetting, env);
	const accountId = binding?.trim() || undefined;
	const missingAccountFor = preset.requiresAccountId && !accountId
		? CLOUDFLARE_OPERATIONS.filter((op) => paths[CLOUDFLARE_TOOL_PATHS[op]]?.includes("{accountId}"))
		: [];
	if (missingAccountFor.length > 0) {
		const missing = accountIdSetting ? missingVariables([accountIdSetting], env) : [];
		if (missing.length) warnings.push(`accountId 变量未设置：${missing.join(", ")}`);
		const allBlocked = missingAccountFor.length === CLOUDFLARE_OPERATIONS.length;
		warnings.push(allBlocked ? "缺少 accountId" : `缺少 accountId，以下操作不可用：${missingAccountFor.join("、")}`);
		if (status === "ready") status = allBlocked ? "unconfigured" : "partial";
	}

	return {
		id,
		preset,
		mode,
		baseUrl,
		keys,
		auth,
		usesCloudflareOAuth,
		accountIdSetting,
		accountIdFromOAuth,
		accountId,
		model: raw.model === undefined ? undefined : requiredString(raw.model, `${label}.model`),
		xSearch: booleanValue(raw.xSearch, `${label}.xSearch`, false),
		paths,
		missingAccountFor,
		concurrency: integerInRange(raw.concurrency, `${label}.concurrency`, 1, 64, 4),
		cooldownSeconds: integerInRange(raw.cooldownSeconds, `${label}.cooldownSeconds`, 0, 86_400, defaultCooldownSeconds),
		retrySameInstance: raw.retrySameInstance === undefined
			? undefined
			: integerAtLeast(raw.retrySameInstance, `${label}.retrySameInstance`, 0, 0),
		timeoutMs: raw.timeoutMs === undefined
			? undefined
			: integerAtLeast(raw.timeoutMs, `${label}.timeoutMs`, 1, DEFAULT_LIMITS.timeoutMs),
		enabled,
		failover: booleanValue(raw.failover, `${label}.failover`, true),
		priority: raw.priority === undefined
			? undefined
			: integerInRange(raw.priority, `${label}.priority`, 0, 999, 0),
		userAgent: raw.userAgent === undefined ? undefined : stringValue(raw.userAgent, `${label}.userAgent`),
		keyQuota: resolveKeyQuota(raw.keyQuota, preset, label),
		status,
		warnings,
	};
}

export function chainPosition(instance: ResolvedInstance, kind: ChainKind): number | undefined {
	if (!instance.preset.capabilities[kind]) return undefined;
	return instance.priority ?? instance.preset.defaultPriority[kind];
}

/** 实例已启用且至少一个操作已就绪。 */
export function callableInstance(instance: ResolvedInstance): boolean {
	return instance.enabled && instance.status !== "unconfigured";
}

/** 返回本地可见的缺配置原因；部分可用的实例按本次操作判断。 */
export function instanceUnavailableReason(instance: ResolvedInstance, operation: ToolOperation): string | undefined {
	if (!instance.enabled) return "已禁用";
	if (instance.status === "unconfigured") return instance.warnings.join("；") || "未配置";
	if (operation !== "map" && instance.missingAccountFor.includes(operation)) {
		return `缺少 accountId，${operation} 不可用`;
	}
	return undefined;
}

function buildChain(value: unknown, kind: ChainKind, field: string, instances: ResolvedInstance[]): string[] {
	const available = (instance: ResolvedInstance): boolean => {
		if (instance.status !== "partial") return callableInstance(instance);
		if (kind === "search") return !instanceUnavailableReason(instance, "search");
		return FETCH_FORMATS.some((format) => !instanceUnavailableReason(instance, format));
	};
	if (value !== undefined) {
		if (!Array.isArray(value)) invalid(`${field} 必须是数组`);
		const byId = new Map(instances.map((instance) => [instance.id, instance]));
		return Array.from(value, (item, index) => {
				const id = requiredString(item, `${field}[${index}]`);
				const instance = byId.get(id);
				if (!instance) invalid(`${field} 引用了不存在的实例：${id}`);
				return instance;
			})
			.filter(available)
			.map((instance) => instance.id);
	}

	const order = new Map(instances.map((instance, index) => [instance.id, index]));
	return instances
		.filter((instance) => available(instance) && chainPosition(instance, kind) !== undefined)
		.sort((left, right) => {
			const position = (chainPosition(left, kind) ?? 0) - (chainPosition(right, kind) ?? 0);
			if (position !== 0) return position;
			return (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0);
		})
		.map((instance) => instance.id);
}

function resolveLimits(value: unknown): Limits {
	const raw = optionalRecord(value, "limits");
	return {
		maxResults: integerInRange(raw.maxResults, "limits.maxResults", 1, 20, DEFAULT_LIMITS.maxResults),
		maxPages: integerAtLeast(raw.maxPages, "limits.maxPages", 1, DEFAULT_LIMITS.maxPages),
		timeoutMs: integerAtLeast(raw.timeoutMs, "limits.timeoutMs", 1, DEFAULT_LIMITS.timeoutMs),
		crawlTimeoutMs: integerAtLeast(raw.crawlTimeoutMs, "limits.crawlTimeoutMs", 1, DEFAULT_LIMITS.crawlTimeoutMs),
	};
}

function errorClassList(value: unknown, label: string, fallback: readonly ErrorClass[]): ErrorClass[] {
	if (value === undefined) return [...fallback];
	if (!Array.isArray(value)) invalid(`${label} 必须是数组`);
	return Array.from(value, (item, index) => {
		const name = requiredString(item, `${label}[${index}]`);
		if (!(ERROR_CLASSES as readonly string[]).includes(name)) invalid(`${label} 含未知错误类：${name}`);
		return name as ErrorClass;
	});
}

function resolveFailover(value: unknown): FailoverConfig {
	const raw = optionalRecord(value, "failover");
	const explicitOn = raw.on !== undefined;
	const explicitStopOn = raw.stopOn !== undefined;
	let on: ErrorClass[];
	let stopOn: ErrorClass[];
	if (explicitOn && explicitStopOn) {
		on = errorClassList(raw.on, "failover.on", DEFAULT_FAILOVER.on);
		stopOn = errorClassList(raw.stopOn, "failover.stopOn", DEFAULT_FAILOVER.stopOn);
		const overlap = on.filter((name) => stopOn.includes(name));
		if (overlap.length) invalid(`failover.on 与 failover.stopOn 不能重叠：${overlap.join(", ")}`);
	} else if (explicitStopOn) {
		stopOn = errorClassList(raw.stopOn, "failover.stopOn", DEFAULT_FAILOVER.stopOn);
		on = DEFAULT_FAILOVER.on.filter((name) => !stopOn.includes(name));
	} else if (explicitOn) {
		on = errorClassList(raw.on, "failover.on", DEFAULT_FAILOVER.on);
		stopOn = DEFAULT_FAILOVER.stopOn.filter((name) => !on.includes(name));
	} else {
		on = [...DEFAULT_FAILOVER.on];
		stopOn = [...DEFAULT_FAILOVER.stopOn];
	}

	const maxAttempts = raw.maxAttempts === undefined
		? undefined
		: integerAtLeast(raw.maxAttempts, "failover.maxAttempts", 1, 1);

	return {
		enabled: booleanValue(raw.enabled, "failover.enabled", DEFAULT_FAILOVER.enabled),
		on,
		stopOn,
		maxAttempts,
		retrySameInstance: integerAtLeast(
			raw.retrySameInstance,
			"failover.retrySameInstance",
			0,
			DEFAULT_FAILOVER.retrySameInstance,
		),
		cooldownSeconds: integerInRange(
			raw.cooldownSeconds,
			"failover.cooldownSeconds",
			0,
			86_400,
			DEFAULT_FAILOVER.cooldownSeconds,
		),
	};
}

function resolveCloudflareOAuth(value: unknown): CloudflareOAuthConfig {
	const raw = optionalRecord(value, "cloudflareOAuth");
	const field = (name: keyof CloudflareOAuthConfig): string =>
		raw[name] === undefined
			? DEFAULT_CLOUDFLARE_OAUTH[name]
			: requiredString(raw[name], `cloudflareOAuth.${name}`);
	return {
		clientId: field("clientId"),
		redirectUri: field("redirectUri"),
		authorizeUrl: field("authorizeUrl"),
		tokenUrl: field("tokenUrl"),
		scopes: field("scopes"),
	};
}

/** 首次无配置文件时的默认配置：内置匿名 anysearch 兜底，排在用户自配实例之后；从配置移除后不再兜底。 */
export function defaultConfigFile(): ConfigFile {
	return {
		instances: [{ id: "anysearch", preset: "anysearch", mode: "sdk", keys: [], priority: 999 }],
	};
}

/** 校验并解析配置，纯函数，便于测试与面板复用。 */
export function resolveConfig(
	file: ConfigFile,
	env: NodeJS.ProcessEnv = process.env,
	options?: ResolveConfigOptions,
): LoadedConfig {
	if (!isRecord(file)) invalid("配置必须是对象");
	const rawInstances = file.instances ?? [];
	if (!Array.isArray(rawInstances)) invalid("instances 必须是数组");

	const failover = resolveFailover(file.failover);
	const instances = Array.from(rawInstances, (value, index) =>
		resolveInstance(value, index, env, failover.cooldownSeconds, options),
	);
	const ids = new Set<string>();
	for (const instance of instances) {
		if (ids.has(instance.id)) invalid(`实例 id 重复：${instance.id}`);
		ids.add(instance.id);
	}

	const searchChain = buildChain(file.defaultChain, "search", "defaultChain", instances);
	const fetchChain = buildChain(file.fetchChain, "fetch", "fetchChain", instances);

	return {
		file,
		instances,
		searchChain,
		fetchChain,
		limits: resolveLimits(file.limits),
		failover,
		cloudflareOAuth: resolveCloudflareOAuth(file.cloudflareOAuth),
		userAgent: file.userAgent === undefined ? undefined : stringValue(file.userAgent, "userAgent"),
		warnings: instances.flatMap((instance) => instance.warnings.map((warning) => `${instance.id}: ${warning}`)),
	};
}

/** 空文件与不存在的文件都按空配置处理，其余解析失败直接报错。 */
function parseConfigText(text: string, path: string): ConfigFile {
	if (!text.trim()) return {};
	let parsed: unknown;
	try {
		parsed = parse(text);
	} catch {
		invalid(`配置文件无法解析，未修改文件: ${path}`);
	}
	if (!isRecord(parsed)) invalid(`配置文件必须是对象，未修改文件: ${path}`);
	return parsed as ConfigFile;
}

/** 配置读写：JSONC 注释与 BOM、换行符保留，写入走临时文件 + rename。 */
export class ConfigStore {
	readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	load(env: NodeJS.ProcessEnv = process.env, options?: ResolveConfigOptions): LoadedConfig {
		const { text, exists } = this.read();
		const file = exists ? parseConfigText(text, this.path) : defaultConfigFile();
		return resolveConfig(file, env, options);
	}

	/** 读入、修改、校验后原子写回；任一步失败都不改动原文件。 */
	update(
		mutate: (file: ConfigFile) => void,
		env: NodeJS.ProcessEnv = process.env,
		options?: ResolveConfigOptions,
	): LoadedConfig {
		return this.withWriteLock(() => {
			const { raw, text, exists } = this.read();
			const file = exists ? parseConfigText(text, this.path) : defaultConfigFile();
			mutate(file);
			const loaded = resolveConfig(file, env, options);
			this.write(file, raw, exists);
			return loaded;
		});
	}

	/** 从同一份配置快照选择 OAuth 回填目标，没有目标时保留原文件。 */
	backfillCloudflareAccountId(
		accountId: string,
		env: NodeJS.ProcessEnv,
		options: BackfillCloudflareOptions = {},
	): { updatedInstances: string[]; rollback?: () => void } {
		const needsWrite = this.needsCloudflareBackfill(accountId, env, options);
		if (!needsWrite && !this.hasExistingWriteLock()) return { updatedInstances: [] };
		return this.withWriteLock(() => {
			const { raw, text, exists } = this.read();
			if (!exists) return { updatedInstances: [] };
			const file = parseConfigText(text, this.path);
			const { instances } = resolveConfig(file, env);
			const targets = this.backfillTargets(file, instances, accountId, options);
			if (!targets.length) return { updatedInstances: [] };
			for (const target of targets) {
				const entry = (file.instances as Record<string, unknown>[])[target.index]!;
				entry.accountId = accountId;
				entry.oauthBackfilledAccountId = accountId;
			}
			const written = this.write(file, raw, exists);
			return {
				updatedInstances: targets.map((target) => target.id),
				rollback: () => this.withWriteLock(() => this.writeRaw(raw, written, true)),
			};
		});
	}

	private needsCloudflareBackfill(
		accountId: string,
		env: NodeJS.ProcessEnv,
		options: BackfillCloudflareOptions,
	): boolean {
		const { raw, text, exists } = this.read();
		if (!exists) return false;
		const file = parseConfigText(text, this.path);
		const { instances } = resolveConfig(file, env);
		if (!this.backfillTargets(file, instances, accountId, options).length) return false;
		const current = this.read();
		if (current.raw !== raw) invalid(`配置文件已被其他进程修改，未写入: ${this.path}`);
		return true;
	}

	private backfillTargets(
		file: ConfigFile,
		instances: ResolvedInstance[],
		accountId: string,
		options: BackfillCloudflareOptions,
	): { index: number; id: string }[] {
		if (!Array.isArray(file.instances)) return [];
		const targets: { index: number; id: string }[] = [];
		for (const [index, instance] of instances.entries()) {
			if (options.instanceId !== undefined && instance.id !== options.instanceId) continue;
			if (!instance.usesCloudflareOAuth) continue;
			const current = instance.accountIdSetting;
			if (current && (!instance.accountIdFromOAuth || current === accountId)) continue;
			targets.push({ index, id: instance.id });
		}
		return targets;
	}

	save(file: ConfigFile, env: NodeJS.ProcessEnv = process.env, options?: ResolveConfigOptions): void {
		this.withWriteLock(() => {
			const { raw, exists } = this.read();
			resolveConfig(file, env, options);
			this.write(file, raw, exists);
		});
	}

	private lockTarget(): string {
		const oauthTarget = join(dirname(this.path), "search-oauth");
		return existsSync(`${oauthTarget}.lock.sqlite`) ? oauthTarget : this.path;
	}

	private hasExistingWriteLock(): boolean {
		const target = this.lockTarget();
		return existsSync(`${target}.lock.sqlite`);
	}

	private withWriteLock<T>(action: () => T): T {
		return withSiblingSqliteLock(this.lockTarget(), action);
	}

	private read(): { raw: string; text: string; exists: boolean } {
		const exists = existsSync(this.path);
		const raw = exists ? readFileSync(this.path, "utf8") : "";
		return { raw, text: raw.replace(/^\uFEFF/, ""), exists };
	}

	private write(file: ConfigFile, previousRaw: string, existed: boolean): string {
		const newline = previousRaw.includes("\r\n") ? "\r\n" : "\n";
		const bom = previousRaw.startsWith("\uFEFF") ? "\uFEFF" : "";
		const next = bom + `${stringify(file, null, 2)}\n`.replace(/\r?\n/g, newline);
		this.writeRaw(next, previousRaw, existed);
		return next;
	}

	private writeRaw(next: string, previousRaw: string, existed: boolean): void {
		mkdirSync(dirname(this.path), { recursive: true });
		const temp = `${this.path}.${randomUUID()}.tmp`;
		const mode = existed ? statSync(this.path).mode & 0o777 : 0o600;
		const fd = openSync(temp, "wx", mode);
		try {
			try {
				writeFileSync(fd, next, "utf8");
			} finally {
				closeSync(fd);
			}
			const current = existsSync(this.path) ? readFileSync(this.path, "utf8") : "";
			if (current !== previousRaw) invalid(`配置文件已被其他进程修改，未写入: ${this.path}`);
			renameSync(temp, this.path);
		} finally {
			if (existsSync(temp)) unlinkSync(temp);
		}
	}
}
