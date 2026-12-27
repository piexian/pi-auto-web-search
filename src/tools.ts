import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionCommandContext, Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateToolArguments, type JsonObject, type JsonValue } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { ConfigStore, type LoadedConfig, type ResolveConfigOptions } from "./config.ts";
import {
	CloudflareOAuth,
	DEFAULT_CONFIG_PATH,
	LEGACY_OAUTH_TARGET,
	logoutLegacyOAuth,
	migrateLegacyOAuthToken,
	readAllInstanceOAuthTokens,
	readInstanceOAuthToken,
	readOAuthToken,
	type OAuthToken,
} from "./cloudflare-oauth.ts";
import { HttpClient, ProviderError, type PrefilteredSkip, type ProviderAttempt, type ProviderSkip } from "./http.ts";
import { oauthLockTarget } from "./oauth-lock.ts";
import { formatInstanceQuotaSummary, UsageStore } from "./key-quota.ts";
import { SearchService, ToolRequestError, type ExtractResponse, type MapResponse, type SearchResponse } from "./search-service.ts";
import { formatTimeoutLabel, instanceChainBadge, instanceStatusLabel, openSearchPanel, runCloudflareLogin, runCloudflareLogout } from "./settings-ui.ts";
import { ADAPTERS } from "./adapters/index.ts";
import { FETCH_FORMATS, type AdapterCapabilities, type MapLink, type SearchResult } from "./adapters/types.ts";
import type { PresetId } from "./presets.ts";

/** 单条摘要在工具输出里的上限，避免把长正文全部塞回模型上下文。 */
const SNIPPET_CHARS = 400;

/** contents 为 markdown 时单条结果的正文上限。 */
const CONTENT_CHARS = 2_000;

/** 公共抓取正文预算；结构化内容必须能完整返回。 */
const FETCH_CHARS = 12_000;

/** 配置文件路径：默认 ~/.pi/agent/search.json，PI_SEARCH_CONFIG 供测试与临时配置覆盖。 */
export function resolveConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	return env.PI_SEARCH_CONFIG ?? DEFAULT_CONFIG_PATH;
}

export interface SearchRuntimeOptions {
	configPath: string;
	/** Cloudflare OAuth 多实例令牌目录，默认与配置文件同目录下的 search-oauth。 */
	oauthDir?: string;
	/** 旧版 Cloudflare OAuth 单文件令牌路径，默认与配置文件同目录下的 search-oauth.json。 */
	legacyTokenPath?: string;
	/** 按密钥调用次数记录文件路径，默认与配置文件同目录下的 search-usage.json。 */
	usagePath?: string;
	env?: NodeJS.ProcessEnv;
	clock?: () => number;
	/** 仅供测试注入 OAuth 端点与 fetch 实现。 */
	oauthFetch?: typeof globalThis.fetch;
	oauthAccountsUrl?: string;
	oauthRevokeUrl?: string;
}

/** 搜索与抓取工具的运行期状态：配置未变时复用同一个 HttpClient，冷却与并发闸门才能跨调用生效。 */
export class SearchRuntime {
	readonly configPath: string;
	readonly oauthDir: string;
	readonly oauthLockTarget: string;
	readonly legacyTokenPath: string;
	readonly usagePath: string;
	readonly store: ConfigStore;
	readonly usage: UsageStore;
	readonly env: NodeJS.ProcessEnv;
	private readonly clock?: () => number;
	private readonly oauthFetch?: typeof globalThis.fetch;
	private readonly oauthAccountsUrl?: string;
	private readonly oauthRevokeUrl?: string;
	private loaded?: { signature: string; config: LoadedConfig; service: SearchService };
	private readonly oauthCache = new Map<string, { key: string; client: CloudflareOAuth }>();
	lastSuccess?: string;
	private readonly failures = new Map<string, string>();
	private readonly oauthReadErrors = new Map<string | undefined, string>();
	private migrationError?: string;

	constructor(options: SearchRuntimeOptions) {
		this.configPath = options.configPath;
		this.oauthDir = options.oauthDir ?? join(dirname(options.configPath), "search-oauth");
		this.oauthLockTarget = oauthLockTarget(options.configPath);
		this.legacyTokenPath = options.legacyTokenPath ?? join(dirname(options.configPath), "search-oauth.json");
		this.usagePath = options.usagePath ?? join(dirname(options.configPath), "search-usage.json");
		this.store = new ConfigStore(options.configPath);
		this.clock = options.clock;
		this.usage = new UsageStore({ filePath: this.usagePath, clock: this.clock });
		this.env = options.env ?? process.env;
		this.oauthFetch = options.oauthFetch;
		this.oauthAccountsUrl = options.oauthAccountsUrl;
		this.oauthRevokeUrl = options.oauthRevokeUrl;
	}

	migrateLegacyTokens(targetId?: string): string[] {
		if (!statSync(this.legacyTokenPath, { throwIfNoEntry: false })) return [];
		const eligible = this.store.load(this.env).instances.filter(instance => instance.usesCloudflareOAuth);
		const only = eligible.length === 1 ? eligible[0] : undefined;
		if (!targetId && only?.accountIdSetting && (!only.accountId || only.accountId !== this.legacyToken()?.account_id)) return [];
		return migrateLegacyOAuthToken({
			legacyTokenPath: this.legacyTokenPath, tokenDir: this.oauthDir, lockTarget: this.oauthLockTarget,
			instanceIds: eligible.map(instance => instance.id), targetId,
		});
	}

	legacyToken(): OAuthToken | undefined {
		return readOAuthToken(this.legacyTokenPath);
	}

	logoutLegacy() {
		return logoutLegacyOAuth({
			legacyTokenPath: this.legacyTokenPath, tokenDir: this.oauthDir, lockTarget: this.oauthLockTarget, config: this.store.load(this.env).cloudflareOAuth,
			fetch: this.oauthFetch, revokeUrl: this.oauthRevokeUrl,
		});
	}

	oauthProblem(id: string): string | undefined {
		return this.oauthReadErrors.get(id) ?? this.oauthReadErrors.get(undefined) ?? this.migrationError;
	}

	oauthNotices(): string[] {
		const notices = Array.from(this.oauthReadErrors, ([id, error]) =>
			`Cloudflare OAuth ${id ? `实例 ${id} 的凭据` : "目录"}读取失败：${error}`);
		if (this.migrationError) notices.push(this.migrationError);
		else {
			try {
				if (this.legacyToken()) notices.push(`旧版 OAuth 授权尚未迁移：/search migrate cloudflare <实例> 认领，或 /search logout cloudflare ${LEGACY_OAUTH_TARGET} 撤销`);
			} catch (error) {
				notices.push(`旧版 OAuth 凭据读取失败：${messageOf(error)}`);
			}
		}
		return notices;
	}

	private autoMigrate(): void {
		try {
			this.migrateLegacyTokens();
			this.migrationError = undefined;
		} catch (error) {
			this.migrationError = `旧版 OAuth 迁移失败：${messageOf(error)}`;
		}
	}

	/** 读取指定实例当前保存的 Cloudflare OAuth 令牌。 */
	oauthToken(instanceId: string): OAuthToken | undefined {
		try {
			return readInstanceOAuthToken(this.oauthDir, instanceId)?.token;
		} catch (error) {
			this.oauthReadErrors.set(instanceId, messageOf(error));
			return undefined;
		}
	}

	/** 读取所有已保存的 Cloudflare OAuth 实例令牌。 */
	oauthTokens(): Record<string, OAuthToken> {
		this.oauthReadErrors.clear();
		return readAllInstanceOAuthTokens(this.oauthDir, (id, error) => this.oauthReadErrors.set(id, messageOf(error)));
	}

	/** 供配置解析使用的 OAuth 摘要，让无静态 key 的 cloudflare sdk 实例在登录后立即就绪。 */
	resolveOptions(): ResolveConfigOptions {
		const tokens = this.oauthTokens();
		const summaries = Object.entries(tokens).map(([id, token]) => [id, { accountId: token.account_id || undefined }] as const);
		const failures = new Set(this.oauthReadErrors.keys());
		if (this.migrationError) failures.add(undefined);
		return { cloudflareOAuthTokens: Object.fromEntries(summaries), cloudflareOAuthReadFailures: failures };
	}

	/** 按实例复用 CloudflareOAuth 客户端，保留 beginLogin → completeLogin 之间的内存 state。 */
	cloudflareOAuth(instanceId: string, config?: LoadedConfig): CloudflareOAuth {
		const oauthConfig = (config ?? this.store.load(this.env)).cloudflareOAuth;
		const key = JSON.stringify(oauthConfig);
		const cached = this.oauthCache.get(instanceId);
		if (cached?.key !== key) {
			const client = new CloudflareOAuth({
				instanceId,
				config: oauthConfig,
				configPath: this.configPath,
				tokenDir: this.oauthDir,
				lockTarget: this.oauthLockTarget,
				env: this.env,
				clock: this.clock,
				fetch: this.oauthFetch,
				accountsUrl: this.oauthAccountsUrl,
				revokeUrl: this.oauthRevokeUrl,
			});
			this.oauthCache.set(instanceId, { key, client });
			return client;
		}
		return cached.client;
	}

	/** 读取配置并返回服务；配置或 OAuth 令牌文件改动后重建，解析失败时直接抛出配置错误。 */
	snapshot(): { config: LoadedConfig; service: SearchService } {
		this.autoMigrate();
		const signature = this.signature();
		if (this.loaded?.signature !== signature) {
			const config = this.store.load(this.env, this.resolveOptions());
			const service = new SearchService(
				config,
				new HttpClient(config, {
					env: this.env,
					cloudflareOAuth: {
						accessToken: (id, account) => this.cloudflareOAuth(id, config).accessToken(account),
					},
					usage: this.usage,
					onInstanceFailure: (hop) => this.recordFailure(hop.instance, failureLabel(hop.code, hop.status)),
					clock: this.clock,
				}),
			);
			this.loaded = { signature, config, service };
		}
		return this.loaded;
	}

	/** 配置或 OAuth 状态写入后丢弃缓存，让下一次 snapshot 重新解析。 */
	reload(): void {
		this.loaded = undefined;
	}

	/** 记下失败实例的原因，面板据此显示「上次错误」。 */
	recordFailure(instance: string, message: string): void {
		if (instance) this.failures.set(instance, message);
	}

	recordSuccess(instance: string): void {
		this.lastSuccess = instance;
		this.failures.delete(instance);
	}

	lastFailure(instance: string): string | undefined {
		return this.failures.get(instance);
	}

	private signature(): string {
		return `${fileSignature(this.configPath)}|${fileSignature(this.legacyTokenPath)}|${oauthDirSignature(this.oauthDir)}`;
	}
}

function fileSignature(path: string): string {
	try {
		const stats = statSync(path);
		return `${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
	} catch (error) {
		return `stat:${(error as NodeJS.ErrnoException).code}`;
	}
}

function oauthDirSignature(dir: string): string {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch (error) {
		return `readdir:${(error as NodeJS.ErrnoException).code}`;
	}
	return entries
		.filter((name) => name.endsWith(".json"))
		.sort()
		.map((name) => `${name}:${fileSignature(join(dir, name))}`)
		.join(",");
}

/** 纯 enum 的字符串枚举：各供应商都接受，且能保留字面量类型。 */
function stringEnum<const T extends readonly string[]>(values: T, description: string) {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });
}

const PROVIDER_GUIDELINE = "Omit provider by default. Set it only when the user explicitly names a provider.";

/** pi 校验前和直接 execute 时都检查原始路由字段，避免误走默认链。 */
function providerRouting(operation: keyof AdapterCapabilities) {
	const providers = Object.values(ADAPTERS)
		.filter((adapter) => adapter.capabilities[operation])
		.map((adapter) => adapter.preset);
	const parameter = Type.Optional(Type.Unsafe<PresetId>({
		type: "string",
		description: "默认按配置顺序调用；仅在用户点名供应商时传其 preset ID",
	}));

	function checkRoute(args: unknown): void {
		if (args !== null && typeof args === "object") {
			let message: string | undefined;
			if (Object.hasOwn(args, "instance") || Object.hasOwn(args, "chain")) {
				message = "不再接受 instance 或 chain；要指定供应商，请使用 provider";
			} else if ("provider" in args && !(typeof args.provider === "string" && args.provider.trim() === "") && !providers.some((id) => id === args.provider)) {
				message = `web-${operation} 不支持此 provider，可选值：${providers.join("、")}`;
			}
			if (message) throw new ToolRequestError(`参数错误：${message}`);
		}
	}

	const name = `web-${operation}`;
	const invalidInput = () => new ToolRequestError(`参数错误：请检查 ${name} 的参数名称、类型和取值范围`);

	function prepareArguments<S extends TSchema>(args: unknown, parameters: S): Static<S> {
		checkRoute(args);
		// 模型常把可选路由参数填成空串；去掉空白 provider，保持与省略参数一致且不改动原入参。
		let normalizedArgs = args;
		if (args !== null && typeof args === "object" && "provider" in args && typeof args.provider === "string" && args.provider.trim() === "") {
			const copy: Record<string, unknown> = { ...args };
			delete copy.provider;
			normalizedArgs = copy;
		}
		// pi 的校验异常包含完整原始参数，不能直接作为嵌套调用的错误文本。
		try {
			return validateToolArguments({ name, description: "", parameters }, {
				type: "toolCall", id: "", name, arguments: normalizedArgs as JsonObject,
			});
		} catch {
			throw invalidInput();
		}
	}

	function checkInput(args: unknown, parameters: TSchema): void {
		checkRoute(args);
		if (!Value.Check(parameters, args)) throw invalidInput();
	}

	return { parameter, prepareArguments, checkInput };
}

const searchRouting = providerRouting("search");
const fetchRouting = providerRouting("fetch");
const mapRouting = providerRouting("map");

/** 搜索工具参数。 */
const searchParameters = Type.Object({
	query: Type.String({ description: "搜索关键词" }),
	provider: searchRouting.parameter,
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, description: "结果条数，默认 10，上限 20" })),
	quality: Type.Optional(
		stringEnum(["basic", "advanced", "deep"] as const, "搜索深度或推理档位，默认 basic，各供应商按自身能力映射"),
	),
	sourceMode: Type.Optional(
		stringEnum(
			["public", "authoritative", "mixed"] as const,
			"信源范围，默认按供应商默认信源；腾讯云对应官方 Mode（0 公开 / 1 权威 / 2 混合）",
		),
	),
	topic: Type.Optional(
		stringEnum(["general", "news"] as const, "搜索主题，默认不传；news 映射各供应商的新闻入口"),
	),
	country: Type.Optional(
		Type.String({ description: "地区偏好，ISO 3166-1 alpha-2 两字母代码（如 US、JP），仅影响结果排序偏置" }),
	),
	domains: Type.Optional(Type.Array(Type.String(), { description: "只保留这些域名" })),
	excludeDomains: Type.Optional(Type.Array(Type.String(), { description: "排除这些域名" })),
	freshness: Type.Optional(stringEnum(["day", "week", "month", "year"] as const, "结果时间范围")),
	contents: Type.Optional(stringEnum(["none", "summary", "markdown"] as const, "结果正文的形式")),
	answer: Type.Optional(Type.Boolean({ description: "同时返回整理后的答案，仅部分供应商支持" })),
}, { additionalProperties: false });

/** 站点地图工具参数。 */
const mapParameters = Type.Object({
	url: Type.String({ description: "要遍历的 http(s) 站点地址" }),
	instructions: Type.Optional(
		Type.String({ description: "站点地图指引，仅 Tavily 兑现；Firecrawl 跳过并写 notes" }),
	),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "返回 URL 条数，默认 50，上限 100" })),
	provider: mapRouting.parameter,
}, { additionalProperties: false });

/** 抓取工具参数。 */
const fetchParameters = Type.Object({
	url: Type.String({ description: "要抓取的 http(s) 地址" }),
	format: Type.Optional(
		stringEnum(
			FETCH_FORMATS,
			"markdown（默认）、text、html、json、links；支持原生 text 的供应商按请求格式返回，其他仅 Markdown 实例由公共服务转换；html/json/links 仅 Firecrawl 与 Cloudflare 兑现，其余实例跳过",
		),
	),
	schema: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), {
			description: "JSON 抓取结构；不传 format 时当作 json；Firecrawl 与 Cloudflare 支持",
		}),
	),
	provider: fetchRouting.parameter,
}, { additionalProperties: false });

/** 搜索成功的结构化输出。 */
const searchSuccessOutput = Type.Object({
	query: Type.String(),
	providerUsed: Type.String(),
	degraded: Type.Boolean(),
	elapsedMs: Type.Number(),
	notes: Type.Array(Type.String()),
	answer: Type.Optional(Type.String()),
	results: Type.Array(
		Type.Object({
			title: Type.String(),
			url: Type.String(),
			providerUsed: Type.String(),
			snippet: Type.Optional(Type.String()),
			content: Type.Optional(Type.String()),
			date: Type.Optional(Type.String()),
			score: Type.Optional(Type.Number()),
			degraded: Type.Optional(Type.Boolean()),
		}),
	),
});

/** 站点地图成功的结构化输出。 */
const mapSuccessOutput = Type.Object({
	url: Type.String(),
	providerUsed: Type.String(),
	degraded: Type.Boolean(),
	elapsedMs: Type.Number(),
	notes: Type.Array(Type.String()),
	links: Type.Array(
		Type.Object({
			url: Type.String(),
			title: Type.Optional(Type.String()),
			description: Type.Optional(Type.String()),
		}),
	),
});

/** 抓取成功的结构化输出。 */
const fetchSuccessOutput = Type.Object({
	url: Type.String(),
	providerUsed: Type.String(),
	degraded: Type.Boolean(),
	elapsedMs: Type.Number(),
	format: Type.String(),
	chars: Type.Number(),
	truncated: Type.Boolean(),
	notes: Type.Array(Type.String()),
	title: Type.Optional(Type.String()),
	content: Type.String(),
});

/** 失败时的结构化输出：错误摘要、按顺序排列的尝试链与未尝试实例。 */
const failureOutput = Type.Object({
	error: Type.String(),
	attempts: Type.Array(
		Type.Object({
			provider: Type.String(),
			code: Type.String(),
			status: Type.Optional(Type.Number()),
		}),
	),
	unattempted: Type.Array(
		Type.Object({
			provider: Type.String(),
		}),
	),
	prefiltered: Type.Optional(
		Type.Array(
			Type.Object({
				provider: Type.String(),
				gaps: Type.Array(Type.String()),
			}),
		),
	),
});

/** 搜索工具的结构化输出，覆盖成功结果与失败尝试链。 */
const searchOutput = Type.Union([searchSuccessOutput, failureOutput]);

/** 抓取工具的结构化输出，覆盖成功正文与失败尝试链。 */
const fetchOutput = Type.Union([fetchSuccessOutput, failureOutput]);

/** 站点地图工具的结构化输出，覆盖成功链接与失败尝试链。 */
const mapOutput = Type.Union([mapSuccessOutput, failureOutput]);

type SearchParams = Static<typeof searchParameters>;

type FetchParams = Static<typeof fetchParameters>;

type MapToolParams = Static<typeof mapParameters>;

/** 搜索工具的结果详情，供 TUI 渲染与测试使用。 */
export interface SearchDetails {
	instance: string;
	providerUsed: string;
	count: number;
	elapsedMs: number;
	degraded: boolean;
	items: string[];
	diagnostics?: string[];
	error?: string;
}

/** 抓取工具的结果详情。 */
export interface FetchDetails {
	instance: string;
	providerUsed: string;
	chars: number;
	elapsedMs: number;
	degraded: boolean;
	title?: string;
	diagnostics?: string[];
	error?: string;
}

/** 站点地图工具的结果详情。 */
export interface MapDetails {
	instance: string;
	providerUsed: string;
	count: number;
	elapsedMs: number;
	degraded: boolean;
	items: string[];
	diagnostics?: string[];
	error?: string;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function configuredService(runtime: SearchRuntime): SearchService {
	try {
		return runtime.snapshot().service;
	} catch (error) {
		throw new ToolRequestError("读取配置失败，请运行 /search status 检查配置", `读取配置失败（${runtime.configPath}）：${messageOf(error)}`);
	}
}

/** 本地诊断保留实例、请求 ID、原始失败和未尝试的实例。 */
export function failureText(error: unknown, configPath: string): string {
	if (!(error instanceof ProviderError)) {
		return `读取配置或请求失败：${messageOf(error)}。运行 /search 查看实例状态（${configPath}）`;
	}
	const summary = error.code === "aborted" && error.instance ? `请求已取消：${error.instance}` : error.message;
	const parts = [error.attempts.length > 0 && error.code !== "aborted" && !error.quotaStorageError ? "请求失败" : summary, ...localDiagnostics(error, error.unattempted)];
	if (error.requestId) parts.push(`请求 ${error.requestId}`);
	if (error.retryAfter !== undefined) parts.push(`建议 ${error.retryAfter}s 后重试`);
	const text = parts.join("；");
	if (error.message.includes("没有可调用的实例") || error.message.includes("实例不可用")) {
		return `${text}。运行 /search 查看实例状态（${configPath}）`;
	}
	return text;
}

/** 实例级记录只供本地详情、面板和命令使用。 */
function localDiagnostics(trace: { skipped: string[]; attempts: ProviderAttempt[] }, remaining: ProviderSkip[] = []): string[] {
	const lines = [...trace.skipped, ...trace.attempts.map((hop) => {
		const state = hop.stage === "request" ? "请求失败" : "请求前跳过";
		return `${state}：${hop.instance}（${hop.provider}）${failureLabel(hop.code, hop.status)}：${hop.message}`;
	})];
	if (remaining.length > 0) lines.push(`未尝试：${remaining.map((item) => item.instance).join("、")}`);
	return lines;
}

/** 公共错误只使用已知分类和供应商元数据，不复用上游消息或本地诊断。 */
function publicErrorMessage(error: unknown): string {
	if (error instanceof ToolRequestError) return error.publicMessage;
	if (!(error instanceof ProviderError)) return "本地处理请求失败，请查看工具详情";
	if (error.quotaStorageError) {
		return error.quotaStorageError.operation === "结算"
			? "本地配额结算失败，已停止切换；请核对供应商用量，不要直接重发请求"
			: "本地配额台账不可用，已停止请求；请检查用量记录或稍后重试";
	}
	if (error.code === "aborted") return "请求已取消";
	const last = error.attempts.at(-1);
	if (last?.stage === "build" && error.code === "invalidRequest") {
		return `参数错误：${last.provider} 不支持这组请求参数`;
	}
	const summary = last?.stage === "request" ? "上游请求失败" : "没有可用供应商";
	const label = failureLabel(error.code, error.status);
	const wait = error.retryAfter;
	const summaryWithCode = `${summary}（${label}）`;
	if (wait !== undefined && Number.isSafeInteger(wait) && wait > 0 && wait <= 86_400) {
		return `${summaryWithCode}，建议 ${wait} 秒后重试`;
	}
	return summaryWithCode;
}

function publicFailure(error: unknown) {
	const failure = error instanceof ProviderError ? error : undefined;
	return failureResult(
		publicErrorMessage(error),
		failure?.attempts ?? [],
		failure?.unattempted ?? [],
		failure?.code === "aborted",
		failure?.prefiltered ?? [],
	);
}

function failureResult(
	message: string,
	hops: ProviderAttempt[],
	remaining: ProviderSkip[],
	cancelled = false,
	prefiltered: PrefilteredSkip[] = [],
) {
	const attempts = hops.filter((hop) => hop.stage === "request").map((hop) => ({
		provider: hop.provider, code: hop.code, ...(hop.status === undefined ? {} : { status: hop.status }),
	}));
	const unattempted = [...hops.filter((hop) => hop.stage !== "request"), ...remaining]
		.map(({ provider }) => ({ provider }));
	const chain = attempts.map((hop) => `${hop.provider} ${failureLabel(hop.code, hop.status)}`).join(" → ");
	const baseText = chain && !cancelled ? `${message}；尝试链：${chain}` : message;
	const text = !cancelled && prefiltered.length > 0
		? `${baseText}；参数预筛跳过（未发请求，不计入切换）：${prefiltered.map((item) => `${item.provider} 不支持 ${item.gaps.join("、")}`).join("；")}`
		: baseText;
	return {
		content: [{ type: "text" as const, text }],
		structuredContent: { error: message, attempts, unattempted, ...(prefiltered.length > 0 ? { prefiltered } : {}) },
		isError: true,
	};
}

function failureLabel(code: string, status: number | undefined): string {
	return status === undefined ? code : `${code} ${status}`;
}

function clip(text: string, limit: number): string {
	const value = text.trim();
	return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

/** 秒级与毫秒级的时长写法。 */
function formatDuration(elapsedMs: number): string {
	return elapsedMs < 1_000 ? `${elapsedMs} ms` : `${(elapsedMs / 1_000).toFixed(1)} s`;
}

/** 单条站点地图链接的 JSON 形态，作为 structuredContent 的一部分。 */
function linkJson(item: MapLink): Record<string, JsonValue> {
	const json: Record<string, JsonValue> = { url: item.url };
	if (item.title !== undefined) json.title = item.title;
	if (item.description !== undefined) json.description = item.description;
	return json;
}

/** 单条结果的 JSON 形态，作为 structuredContent 的一部分。 */
function resultJson(item: SearchResult): Record<string, JsonValue> {
	const json: Record<string, JsonValue> = {
		title: item.title,
		url: item.url,
		providerUsed: item.providerUsed,
	};
	if (item.snippet !== undefined) json.snippet = item.snippet;
	if (item.content !== undefined) json.content = item.content;
	if (item.date !== undefined) json.date = item.date;
	if (item.score !== undefined) json.score = item.score;
	if (item.degraded !== undefined) json.degraded = item.degraded;
	return json;
}

/** 模型看到的搜索结果文本。 */
function searchText(response: SearchResponse, elapsedMs: number): string {
	const lines = [
		`供应商 ${response.providerUsed}`,
		`${response.results.length} 条结果，耗时 ${formatDuration(elapsedMs)}${response.degraded ? "，已切换" : ""}`,
	];
	if (response.answer) lines.push("", `答案：${response.answer}`);
	response.results.forEach((item, index) => {
		lines.push("", `${index + 1}. ${item.title}`, `   ${item.url}`);
		if (item.date) lines.push(`   日期：${item.date}`);
		const body = item.snippet ?? item.content;
		if (body) lines.push(`   ${clip(body, item.snippet ? SNIPPET_CHARS : CONTENT_CHARS)}`);
	});
	if (response.notes.length > 0) lines.push("", `备注：${response.notes.join("；")}`);
	return lines.join("\n");
}

/** 模型看到的站点地图结果文本。 */
function mapText(response: MapResponse, elapsedMs: number): string {
	const lines = [
		`供应商 ${response.providerUsed}`,
		`${response.links.length} 条结果，耗时 ${formatDuration(elapsedMs)}${response.degraded ? "，已切换" : ""}`,
	];
	response.links.forEach((item, index) => {
		if (item.title) {
			lines.push("", `${index + 1}. ${item.title}`, `   ${item.url}`);
		} else {
			lines.push("", `${index + 1}. ${item.url}`);
		}
	});
	if (response.notes.length > 0) lines.push("", `备注：${response.notes.join("；")}`);
	return lines.join("\n");
}

/** 模型看到的抓取结果文本。 */
function fetchText(response: ExtractResponse, content: string, truncated: boolean): string {
	const lines = [`供应商 ${response.providerUsed}${response.degraded ? "（已切换）" : ""}`, `地址：${response.url}`];
	if (response.title) lines.push(`标题：${response.title}`);
	lines.push("", content);
	if (truncated) lines.push("", `正文已截断到 ${FETCH_CHARS} 字符`);
	if (response.notes.length > 0) lines.push("", `备注：${response.notes.join("；")}`);
	return lines.join("\n");
}

/** 搜索结果的 TUI 摘要：实例、供应商、结果数、耗时、是否降级。 */
function searchSummary(details: SearchDetails, theme: Theme, expanded: boolean): string {
	if (details.error) return theme.fg("error", `失败：${details.error}`);
	let text =
		theme.fg("accent", details.instance) +
		theme.fg("dim", `（${details.providerUsed}） · ${details.count} 条 · ${formatDuration(details.elapsedMs)}`);
	if (details.degraded) text += theme.fg("warning", " · 已切换");
	if (expanded && details.items.length > 0) {
		text += `\n${details.items.map((item) => theme.fg("muted", item)).join("\n")}`;
	}
	if (expanded && details.diagnostics?.length) text += `\n${details.diagnostics.join("\n")}`;
	return text;
}

/** 抓取结果的 TUI 摘要：实例、供应商、字符数、耗时。 */
function fetchSummary(details: FetchDetails, theme: Theme, expanded: boolean): string {
	if (details.error && !details.providerUsed) return theme.fg("error", `失败：${details.error}`);
	let text =
		theme.fg("accent", details.instance) +
		theme.fg("dim", `（${details.providerUsed}） · ${details.chars} 字符 · ${formatDuration(details.elapsedMs)}`);
	if (details.degraded) text += theme.fg("warning", " · 已切换");
	if (details.error) text += theme.fg("error", ` · ${details.error}`);
	if (expanded && details.title) text += `\n${theme.fg("muted", details.title)}`;
	if (expanded && details.diagnostics?.length) text += `\n${details.diagnostics.join("\n")}`;
	return text;
}

/** 搜索工具：参数校验交由 search-service，这里只负责翻译错误与组织输出。 */
export function createSearchTool(runtime: SearchRuntime): ToolDefinition<typeof searchParameters, SearchDetails> {
	return {
		name: "web-search",
		label: "Web Search",
		description: "搜索互联网并返回带供应商来源的统一结果；支持多实例自动故障切换，失败时返回尝试链与原因。",
		promptSnippet: "Search the web through the configured provider chain",
		promptGuidelines: [
			PROVIDER_GUIDELINE,
			"Use web-search for internet searches and cite the returned urls.",
			"Use web-fetch when a page's full content is needed instead of a snippet.",
			"Use web-map to discover URLs on a website.",
		],
		prepareArguments: (args) => searchRouting.prepareArguments(args, searchParameters),
		parameters: searchParameters,
		outputSchema: searchOutput,
		async execute(_toolCallId, params: SearchParams, signal) {
			const started = Date.now();
			try {
				searchRouting.checkInput(params, searchParameters);
				const service = configuredService(runtime);
				const response = await service.search({
					query: params.query,
					limit: params.limit,
					quality: params.quality,
					sourceMode: params.sourceMode,
					topic: params.topic,
					country: params.country,
					domains: params.domains,
					excludeDomains: params.excludeDomains,
					freshness: params.freshness,
					contents: params.contents,
					answer: params.answer,
					provider: params.provider,
					signal,
				});
				const elapsedMs = Date.now() - started;
				runtime.recordSuccess(response.instance);
				return {
					content: [{ type: "text", text: searchText(response, elapsedMs) }],
					details: {
						diagnostics: localDiagnostics(response),
						instance: response.instance,
						providerUsed: response.providerUsed,
						count: response.results.length,
						elapsedMs,
						degraded: response.degraded,
						items: response.results.map((item) => item.title),
					},
					structuredContent: {
						query: params.query,
						providerUsed: response.providerUsed,
						degraded: response.degraded,
						elapsedMs,
						notes: response.notes,
						...(response.answer === undefined ? {} : { answer: response.answer }),
						results: response.results.map(resultJson),
					},
				};
			} catch (error) {
				const message = failureText(error, runtime.configPath);
				return {
					...publicFailure(error),
					details: {
						instance: error instanceof ProviderError ? error.instance : "",
						providerUsed: "",
						count: 0,
						elapsedMs: Date.now() - started,
						degraded: false,
						items: [],
						error: message,
					},
				};
			}
		},
		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("web-search ")) + theme.fg("muted", `"${args.query}"`);
			const hints = [args.provider && `供应商 ${args.provider}`, args.limit !== undefined && `${args.limit} 条`];
			const visible = hints.filter((hint): hint is string => Boolean(hint));
			if (visible.length > 0) text += theme.fg("dim", ` · ${visible.join(" · ")}`);
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			return new Text(searchSummary(result.details, theme, expanded), 0, 0);
		},
	};
}

/** 抓取工具：文本可返回预览，结构化内容只完整返回。 */
export function createFetchTool(runtime: SearchRuntime): ToolDefinition<typeof fetchParameters, FetchDetails> {
	return {
		name: "web-fetch",
		label: "Web Fetch",
		description: `抓取单个网页正文，支持多实例自动故障切换。markdown、text 和 html 超过 ${FETCH_CHARS} 字符时返回预览；json 和 links 必须完整返回。`,
		promptSnippet: "Fetch a web page as markdown, text, html, json, or links",
		promptGuidelines: [PROVIDER_GUIDELINE],
		prepareArguments: (args) => fetchRouting.prepareArguments(args, fetchParameters),
		parameters: fetchParameters,
		outputSchema: fetchOutput,
		async execute(_toolCallId, params: FetchParams, signal) {
			const started = Date.now();

			try {
				fetchRouting.checkInput(params, fetchParameters);
				const service = configuredService(runtime);
				const response = await service.extract({
					url: params.url,
					format: params.format,
					provider: params.provider,
					signal,
					...(params.schema === undefined ? {} : { schema: params.schema }),
				});
				runtime.recordSuccess(response.instance);
				const { content: body, format } = response;
				const overBudget = body.length > FETCH_CHARS;
				const structured = format === "json" || format === "links";
				const exceedsStructuredLimit = overBudget && structured;
				const truncated = overBudget && !structured;
				const content = truncated ? body.slice(0, FETCH_CHARS) : body;
				const elapsedMs = Date.now() - started;
				const details: FetchDetails = {
					diagnostics: localDiagnostics(response, exceedsStructuredLimit ? response.unattempted : []),
					instance: response.instance,
					providerUsed: response.providerUsed,
					chars: content.length,
					elapsedMs,
					degraded: response.degraded,
					...(response.title === undefined ? {} : { title: response.title }),
				};
				if (exceedsStructuredLimit) {
					const message = `本地输出超限：${format} 正文有 ${body.length} 个字符，超过 ${FETCH_CHARS} 字符上限，无法完整返回`;
					return {
						...failureResult(message, response.attempts, response.unattempted),
						details: { ...details, error: message },
					};
				}
				return {
					content: [{ type: "text", text: fetchText(response, content, truncated) }],
					details,
					structuredContent: {
						url: response.url,
						providerUsed: response.providerUsed,
						degraded: response.degraded,
						elapsedMs,
						format,
						chars: content.length,
						truncated,
						notes: response.notes,
						...(response.title === undefined ? {} : { title: response.title }),
						content,
					},
				};
			} catch (error) {
				const message = failureText(error, runtime.configPath);
				return {
					...publicFailure(error),
					details: {
						instance: error instanceof ProviderError ? error.instance : "",
						providerUsed: "",
						chars: 0,
						elapsedMs: Date.now() - started,
						degraded: false,
						error: message,
					},
				};
			}
		},
		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("web-fetch ")) + theme.fg("muted", args.url);
			const hints = [args.format && args.format, args.provider && `供应商 ${args.provider}`];
			const visible = hints.filter((hint): hint is string => Boolean(hint));
			if (visible.length > 0) text += theme.fg("dim", ` · ${visible.join(" · ")}`);
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			return new Text(fetchSummary(result.details, theme, expanded), 0, 0);
		},
	};
}

/** 站点地图工具：遍历站点发现 URL，目前 Tavily 与 Firecrawl 兑现。 */
export function createMapTool(runtime: SearchRuntime): ToolDefinition<typeof mapParameters, MapDetails> {
	return {
		name: "web-map",
		label: "Web Map",
		description: "遍历站点发现 URL，目前 Tavily 与 Firecrawl 兑现，支持故障切换。",
		promptSnippet: "Map a website to a list of URLs",
		promptGuidelines: [
			PROVIDER_GUIDELINE,
			"Use web-map to discover which pages exist on a website.",
			"Use web-fetch when a page's full content is needed.",
		],
		prepareArguments: (args) => mapRouting.prepareArguments(args, mapParameters),
		parameters: mapParameters,
		outputSchema: mapOutput,
		async execute(_toolCallId, params: MapToolParams, signal) {
			const started = Date.now();
			try {
				mapRouting.checkInput(params, mapParameters);
				const service = configuredService(runtime);
				const response = await service.map({
					url: params.url,
					instructions: params.instructions,
					limit: params.limit,
					provider: params.provider,
					signal,
				});
				const elapsedMs = Date.now() - started;
				runtime.recordSuccess(response.instance);
				return {
					content: [{ type: "text", text: mapText(response, elapsedMs) }],
					details: {
						diagnostics: localDiagnostics(response),
						instance: response.instance,
						providerUsed: response.providerUsed,
						count: response.links.length,
						elapsedMs,
						degraded: response.degraded,
						items: response.links.map((item) => item.title ?? item.url),
					},
					structuredContent: {
						url: response.url,
						providerUsed: response.providerUsed,
						degraded: response.degraded,
						elapsedMs,
						notes: response.notes,
						links: response.links.map(linkJson),
					},
				};
			} catch (error) {
				const message = failureText(error, runtime.configPath);
				return {
					...publicFailure(error),
					details: {
						instance: error instanceof ProviderError ? error.instance : "",
						providerUsed: "",
						count: 0,
						elapsedMs: Date.now() - started,
						degraded: false,
						items: [],
						error: message,
					},
				};
			}
		},
		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("web-map ")) + theme.fg("muted", args.url);
			const hints = [args.provider && `供应商 ${args.provider}`, args.limit !== undefined && `${args.limit} 条`];
			const visible = hints.filter((hint): hint is string => Boolean(hint));
			if (visible.length > 0) text += theme.fg("dim", ` · ${visible.join(" · ")}`);
			return new Text(text, 0, 0);
		},
		renderResult(result, { expanded }, theme) {
			return new Text(searchSummary(result.details, theme, expanded), 0, 0);
		},
	};
}

/** 实例状态列表；配置文件缺失时提示去哪里创建。 */
export function statusText(runtime: SearchRuntime): string {
	const header = `搜索配置：${runtime.configPath}`;
	let config: LoadedConfig;
	let service: SearchService;
	try {
		const snap = runtime.snapshot();
		config = snap.config;
		service = snap.service;
	} catch (error) {
		return [header, `读取失败：${messageOf(error)}`].join("\n");
	}
	const tokens = runtime.oauthTokens();
	const notices = runtime.oauthNotices();
	if (config.instances.length === 0) {
		return [
			header,
			...notices,
			"还没有实例。在该文件里加入，例如：",
			'{"instances": [{"id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": []}]}',
			"保存后运行 /search 查看状态，/search test [实例] 发一次真实请求。",
		].join("\n");
	}

	const width = Math.max(...config.instances.map((instance) => instance.id.length));
	const lines = [header, "实例："];
	for (const instance of config.instances) {
		const state = instanceStatusLabel(instance);
		const badge = instanceChainBadge(instance, config);
		const badgePart = badge ? ` · ${badge}` : "";
		const quota = formatInstanceQuotaSummary(runtime.usage, instance, runtime.env);
		const quotaPart = quota ? ` · ${quota}` : "";
		const cooldown = service.cooldownSecondsLeft(instance.id);
		const cooldownPart = cooldown > 0 ? ` · 冷却中 ${cooldown}s` : "";
		const warnings = instance.warnings.length > 0 ? `（${instance.warnings.join("；")}）` : "";
		const lastError = runtime.lastFailure(instance.id);
		lines.push(`  ${instance.id.padEnd(width)}  ${instance.preset.id} · ${instance.mode} · ${state}${badgePart}${quotaPart}${cooldownPart}${warnings}${lastError ? ` · 上次错误 ${lastError}` : ""}`);
	}
	const oauthInstanceIds = [
		...new Set([
			...config.instances.filter((instance) => instance.usesCloudflareOAuth).map((instance) => instance.id),
			...Object.keys(tokens),
		]),
	];
	if (oauthInstanceIds.length > 0) {
		const items = oauthInstanceIds.map((id) => {
			const token = tokens[id];
			if (!token && runtime.oauthProblem(id)) return `${id} 凭据不可用`;
			if (!token) return `${id} 未登录（/search login cloudflare ${id}）`;
			return token.account_id ? `${id} 已登录（accountId ${token.account_id}）` : `${id} 已登录`;
		});
		lines.push(`Cloudflare OAuth：${items.join("；")}`);
	}
	lines.push(...notices);
	if (runtime.lastSuccess) lines.push(`上次命中：${runtime.lastSuccess}`);
	const maxLabel = config.failover.maxAttempts === undefined ? "不限" : `${config.failover.maxAttempts} 次`;
	const cooldownLabel = config.failover.cooldownSeconds === 0 ? "不冷却" : `${config.failover.cooldownSeconds}s`;
	lines.push(
		`策略：故障切换${config.failover.enabled ? "开启" : "关闭"} · 最大尝试 ${maxLabel} · 默认冷却 ${cooldownLabel} · 请求超时 ${formatTimeoutLabel(config.limits.timeoutMs)}`,
	);
	lines.push(`搜索链：${config.searchChain.join(" → ") || "（空）"}`);
	lines.push(`抓取链：${config.fetchChain.join(" → ") || "（空）"}`);
	lines.push("测试连接：/search test [实例]");
	return lines.join("\n");
}

function resolveCommandOAuthTarget(
	runtime: SearchRuntime,
	target: string | undefined,
	instanceArg: string | undefined,
	includeStoredTokens: boolean,
): { ok: true; instanceId?: string } | { ok: false } {
	if (target === undefined) return { ok: true };
	if (target === "cloudflare") return { ok: true, instanceId: instanceArg };
	try {
		const matched = runtime.snapshot().config.instances.find((item) => item.id === target);
		if (matched?.usesCloudflareOAuth) return { ok: true, instanceId: target };
	} catch {
		// 忽略读取异常，交由后续登录/登出流程统一报告配置错误。
	}
	if (includeStoredTokens && runtime.oauthToken(target)) return { ok: true, instanceId: target };
	return { ok: false };
}

/** /search 命令：无参数时在交互式终端打开面板，支持 status、test、login/logout cloudflare [实例]。 */
export function createSearchCommand(runtime: SearchRuntime): {
	description: string;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
} {
	return {
		description: "打开设置面板、查看状态、测试连接或登录 Cloudflare OAuth：/search [status|test [实例]|login cloudflare [实例]|logout cloudflare [实例|@legacy]|migrate cloudflare <实例>]",
		async handler(args, ctx) {
			const [action, target, instanceArg] = args.trim().split(/\s+/).filter(Boolean);
			if (action === "test") {
				await testConnection(runtime, target, ctx);
				return;
			}
			if (action === "migrate") {
				if (target !== "cloudflare" || !instanceArg) {
					ctx.ui.notify("用法：/search migrate cloudflare <实例>", "warning");
					return;
				}
				try {
					const claimed = runtime.migrateLegacyTokens(instanceArg);
					runtime.reload();
					ctx.ui.notify(claimed.length ? `旧版 OAuth 授权已迁移到 ${instanceArg}` : "没有可迁移的旧版 OAuth 授权", claimed.length ? "info" : "warning");
				} catch (error) {
					ctx.ui.notify(`旧版 OAuth 迁移失败：${messageOf(error)}`, "error");
				}
				return;
			}
			if (action === "login") {
				const resolved = resolveCommandOAuthTarget(runtime, target, instanceArg, false);
				if (!resolved.ok) {
					ctx.ui.notify("当前仅支持 Cloudflare OAuth 登录：/search login cloudflare [实例]", "warning");
					return;
				}
				if (!ctx.hasUI) {
					ctx.ui.notify("Cloudflare OAuth 登录需要在交互式终端中运行：/search login cloudflare [实例]", "warning");
					return;
				}
				await runCloudflareLogin(ctx, { source: runtime, failureText }, resolved.instanceId);
				return;
			}
			if (action === "logout") {
				const resolved = resolveCommandOAuthTarget(runtime, target, instanceArg, true);
				if (!resolved.ok) {
					ctx.ui.notify("当前仅支持 Cloudflare OAuth 退出：/search logout cloudflare [实例]", "warning");
					return;
				}
				await runCloudflareLogout(ctx, { source: runtime, failureText }, resolved.instanceId);
				return;
			}
			if (action === undefined) {
				if (ctx.mode === "tui" && ctx.hasUI) {
					await openSearchPanel(ctx, { source: runtime, failureText });
					return;
				}
				const hint = "面板只在交互式终端可用：/search status 查看状态，/search test [实例] 测试连接";
				ctx.ui.notify(`${statusText(runtime)}\n${hint}`, "info");
				return;
			}
			if (action !== "status") {
				ctx.ui.notify(
					"用法：/search 打开设置面板；/search status 查看状态；/search test [实例] 测试连接；/search login|logout cloudflare [实例]；/search migrate cloudflare <实例>",
					"warning",
				);
				return;
			}
			ctx.ui.notify(statusText(runtime), "info");
		},
	};
}

const TEST_FETCH_URL = "https://example.com/";

async function testConnection(
	runtime: SearchRuntime,
	instance: string | undefined,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const started = Date.now();
	try {
		const { config, service } = runtime.snapshot();
		const target = instance === undefined
			? config.searchChain.length === 0 && config.fetchChain.length > 0
				? config.instances.find((item) => item.id === config.fetchChain[0])
				: undefined
			: config.instances.find((item) => item.id === instance);

		if (target?.preset.id === "cloudflare") {
			const response = await service.extract({
				url: TEST_FETCH_URL,
				...(instance === undefined ? {} : { instance }),
			});
			runtime.recordSuccess(response.instance);
			const lines = [
				`连接正常：${response.instance}（${response.providerUsed}）`,
				`抓取 ${TEST_FETCH_URL} 返回 ${response.content.length} 字符，耗时 ${formatDuration(Date.now() - started)}${response.degraded ? "，已降级" : ""}`,
				...localDiagnostics(response),
			];
			ctx.ui.notify(lines.join("\n"), "info");
			return;
		}

		const response = await service.search({
			query: "pi coding agent",
			limit: 3,
			...(instance === undefined ? {} : { instance }),
		});
		runtime.recordSuccess(response.instance);
		const lines = [
			`连接正常：${response.instance}（${response.providerUsed}）`,
			`返回 ${response.results.length} 条，耗时 ${formatDuration(Date.now() - started)}${response.degraded ? "，已降级" : ""}`,
			...localDiagnostics(response),
		];
		for (const item of response.results) lines.push(`  ${item.title}  ${item.url}`);
		ctx.ui.notify(lines.join("\n"), "info");
	} catch (error) {
		ctx.ui.notify(`连接失败：${failureText(error, runtime.configPath)}`, "error");
	}
}
