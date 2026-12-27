import { instanceUnavailableReason, type LoadedConfig, type ResolvedInstance, type ToolOperation } from "./config.ts";
import { ProviderError, type HttpClient, type PrefilteredSkip, type ProviderAttempt, type ProviderSkip, type RateLimitInfo } from "./http.ts";
import type { KeyState } from "./key-pool.ts";
import type { PresetId } from "./presets.ts";
import { ADAPTERS } from "./adapters/index.ts";
import { SEARCH_QUALITIES, SOURCE_MODES, TOPICS } from "./adapters/types.ts";
import type {
	ContentsMode,
	ExtractParams,
	FetchOutputFormat,
	Freshness,
	MapLink,
	MapParams,
	SearchAdapter,
	SearchParams,
	SearchQuality,
	SearchResult,
	SourceMode,
	Topic,
} from "./adapters/types.ts";

export const MAX_LIMIT = 20;

export const MAX_MAP_LIMIT = 100;

const DEFAULT_LIMIT = 10;

const DEFAULT_MAP_LIMIT = 50;

const DEFAULT_QUALITY: SearchQuality = "basic";

interface ServiceRoute {
	provider?: PresetId;
	/** 命令与设置面板按实例 ID 测试连接。 */
	instance?: string;
}

export interface SearchRequest extends ServiceRoute {
	query: string;
	limit?: number;
	quality?: SearchQuality;
	sourceMode?: SourceMode;
	topic?: Topic;
	/** 结果地区偏好，ISO 3166-1 alpha-2；统一规范为大写两字母。 */
	country?: string;
	domains?: string[];
	excludeDomains?: string[];
	freshness?: Freshness;
	contents?: ContentsMode;
	answer?: boolean;
	signal?: AbortSignal;
}

interface RouteDiagnostics {
	skipped: string[];
	attempts: ProviderAttempt[];
}

export interface SearchResponse extends RouteDiagnostics {
	results: SearchResult[];
	answer?: string;
	instance: string;
	providerUsed: PresetId;
	degraded: boolean;
	notes: string[];
	requestId?: string;
	rateLimit?: RateLimitInfo;
}

export interface ExtractRequest extends ServiceRoute {
	url: string;
	format?: FetchOutputFormat;
	schema?: Record<string, unknown>;
	signal?: AbortSignal;
}

export interface ExtractResponse extends RouteDiagnostics {
	url: string;
	title?: string;
	format: FetchOutputFormat;
	unattempted: ProviderSkip[];
	content: string;
	instance: string;
	providerUsed: PresetId;
	degraded: boolean;
	notes: string[];
	requestId?: string;
	rateLimit?: RateLimitInfo;
}

export interface MapRequest extends ServiceRoute {
	url: string;
	instructions?: string;
	limit?: number;
	signal?: AbortSignal;
}

export interface MapResponse extends RouteDiagnostics {
	url: string;
	links: MapLink[];
	instance: string;
	providerUsed: PresetId;
	degraded: boolean;
	notes: string[];
	requestId?: string;
	rateLimit?: RateLimitInfo;
}

interface ResolvedChain {
	chain: string[];
	skipped: string[];
	prefiltered: PrefilteredSkip[];
}

/** 公共说明单独构造，本地诊断仍由 Error.message 保存。 */
export class ToolRequestError extends ProviderError {
	readonly publicMessage: string;

	constructor(publicMessage: string, detail = publicMessage, prefiltered: PrefilteredSkip[] = []) {
		super({ instance: "", code: "invalidRequest", message: detail, prefiltered });
		this.publicMessage = publicMessage;
	}
}

function requestError(reason: string, detail = reason): ToolRequestError {
	return new ToolRequestError(`参数错误：${reason}`, detail);
}

/** markdown 转纯文本：去掉标题、强调、链接与代码围栏标记，保留正文。 */
function toPlainText(markdown: string): string {
	return markdown
		.replace(/```[^\n]*\n([\s\S]*?)```/g, "$1")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/(\*\*|__)(.*?)\1/g, "$2")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/^\s*>\s?/gm, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

function normalizeUrl(raw: string): string {
	const value = raw.trim();
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw requestError("url 无效，请提供 HTTP(S) 地址", `url 无效：${value}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw requestError("url 必须是 HTTP(S) 地址", `url 必须是 http(s) 地址：${value}`);
	}
	return url.toString();
}

function domainList(value: string[] | undefined, label: string): string[] | undefined {
	if (value === undefined) return undefined;
	const list = value.map((item) => item.trim()).filter(Boolean);
	if (list.length !== value.length) throw requestError(`${label} 不能包含空字符串`);
	return list.length > 0 ? list : undefined;
}

const COUNTRY_PATTERN = /^[A-Za-z]{2}$/;

/** 地区偏好只接受 ISO 3166-1 alpha-2 两字母，统一规范为大写，其余值按请求错误拒绝。 */
function normalizeCountry(value: string | undefined): string | undefined {
	if (value === undefined || value.trim() === "") return undefined;
	const code = value.trim().toUpperCase();
	if (!COUNTRY_PATTERN.test(code)) {
		throw requestError(`country 必须是 ISO 3166-1 alpha-2 两字母代码，例如 US、JP`);
	}
	return code;
}

/** 校验并补齐搜索参数；limit 上限取工具契约与配置里更小的一个。 */
function normalizeParams(
	config: LoadedConfig,
	request: SearchRequest,
): { params: SearchParams; notes: string[] } {
	const query = request.query.trim();
	if (!query) throw requestError("query 不能为空");

	const limit = request.limit ?? DEFAULT_LIMIT;
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
		throw requestError(`limit 必须是 1 到 ${MAX_LIMIT} 的整数`);
	}
	const capped = Math.min(limit, config.limits.maxResults);
	const notes = capped < limit ? [`结果条数已从 ${limit} 裁剪到 ${capped}`] : [];

	const quality = request.quality ?? DEFAULT_QUALITY;
	if (!SEARCH_QUALITIES.includes(quality)) {
		throw requestError(`quality 必须是 ${SEARCH_QUALITIES.join("、")}`);
	}

	const sourceMode = request.sourceMode;
	if (sourceMode !== undefined && !SOURCE_MODES.includes(sourceMode)) {
		throw requestError(`sourceMode 必须是 ${SOURCE_MODES.join("、")}`);
	}

	const topic = request.topic;
	if (topic !== undefined && !TOPICS.includes(topic)) {
		throw requestError(`topic 必须是 ${TOPICS.join("、")}`);
	}
	const country = normalizeCountry(request.country);

	const params: SearchParams = { query, limit: capped, quality };
	if (sourceMode !== undefined) params.sourceMode = sourceMode;
	if (topic !== undefined) params.topic = topic;
	if (country !== undefined) params.country = country;
	const domains = domainList(request.domains, "domains");
	const excludeDomains = domainList(request.excludeDomains, "excludeDomains");
	if (domains) params.domains = domains;
	if (excludeDomains) params.excludeDomains = excludeDomains;
	if (request.freshness) params.freshness = request.freshness;
	if (request.contents) params.contents = request.contents;
	if (request.answer !== undefined) params.answer = request.answer;
	return { params, notes };
}

/** 按 URL 去重并保留首次出现的顺序；重复项不占结果名额。 */
function uniqueByUrl<T extends { url: string }>(items: T[], limit: number): T[] {
	const seen = new Set<string>();
	const unique: T[] = [];
	for (const item of items) {
		if (seen.has(item.url)) continue;
		seen.add(item.url);
		unique.push(item);
		if (unique.length >= limit) break;
	}
	return unique;
}

function formatPrefiltered(prefiltered: PrefilteredSkip[]): string {
	return prefiltered.map((item) => `${item.provider} 不支持 ${item.gaps.join("、")}`).join("；");
}

function prefilterNotes(prefiltered: PrefilteredSkip[]): string[] {
	if (prefiltered.length === 0) return [];
	return [`参数预筛未参与（未发请求）：${formatPrefiltered(prefiltered)}`];
}

// 仅这三个字段是非空即不支持；answer 仅 true 被拒（false 可用），contents 与 format 属取值受限。
const PRESENCE_ONLY_PARAMS = new Set(["domains", "excludeDomains", "freshness"]);
const CAPABILITY_GAPS = new Set(["抓取", "站点地图"]);

/** 每个缺口对应一条可独立执行的恢复动作；与省略类动作一起做不会互相冲突。 */
function valueHintForGap(gap: string): string {
	// json 预筛只会在携带 schema 时发生：只改 format 或只省略 format 都会再次报错。
	if (gap === "json") return "将 format 改为 markdown 或 text 并同时去掉 schema（或连同 format 一起省略 schema）";
	// html/links 在 extract 入参校验下不可能同时携带 schema，可单独改 format 或省略 format。
	if (gap === "html" || gap === "links") return "将 format 参数改为 markdown 或 text（或省略 format）";
	if (gap === "contents=markdown") return "将 contents 改为 summary 或 none（或省略 contents）";
	if (gap === "contents") return "将 contents 改为 none 或省略 contents";
	if (gap === "answer") return "将 answer 改为 false 或省略 answer";
	if (gap.startsWith("query 超过")) return "缩短 query 到长度限制以内";
	if (gap === "多个 domains") return "将 domains 减少至 1 个或省略 domains";
	const domainsLimit = /^超过 (\d+) 个 domains$/.exec(gap);
	if (domainsLimit) return `将 domains 减少至最多 ${domainsLimit[1]} 个或省略 domains`;
	const excludeLimit = /^超过 (\d+) 个 excludeDomains$/.exec(gap);
	if (excludeLimit) return `将 excludeDomains 减少至最多 ${excludeLimit[1]} 个或省略 excludeDomains`;
	if (gap === "domains 与 excludeDomains 同时使用") return "不要同时传 domains 与 excludeDomains（去掉其中之一）";
	if (gap === "同时搜索 X 并按网站域名过滤") return "去掉 domains 或 excludeDomains 域名过滤参数";
	return `调整或省略 ${gap} 对应的内容`;
}

/** 单个供应商的恢复动作列表；同一供应商的多个缺口按这些动作同时调整即可全部满足。 */
function recoveryActionsForGaps(gaps: string[]): string[] {
	const unique = [...new Set(gaps)];
	const actions: string[] = [];
	const presence = unique.filter((gap) => PRESENCE_ONLY_PARAMS.has(gap));
	const adjustments = unique.filter((gap) => !PRESENCE_ONLY_PARAMS.has(gap) && !CAPABILITY_GAPS.has(gap));
	if (presence.length > 0) actions.push(`省略 ${presence.join("、")}（修改不支持的参数取值无效）`);
	for (const hint of new Set(adjustments.map(valueHintForGap))) actions.push(hint);
	return actions;
}

function emptyChainMessage(
	subject: string,
	provider: PresetId | undefined,
	prefiltered: PrefilteredSkip[],
	unavailableProviders: PresetId[],
	compatibleProviders: PresetId[],
	operationLabel: string,
): string {
	const alternatives = provider ? compatibleProviders.filter((item) => item !== provider) : [];
	if (provider !== undefined && prefiltered.length > 0) {
		const gaps = [...new Set(prefiltered.flatMap((item) => item.gaps))];
		if (gaps.some((gap) => CAPABILITY_GAPS.has(gap))) {
			const capability = gaps.filter((gap) => CAPABILITY_GAPS.has(gap)).join("、");
			return `${subject}：当前供应商 ${provider} 不支持 ${capability}，属于操作能力限制，调整参数无法解决，请去除供应商指定（省略 provider 参数）后重试或改用支持该能力的供应商。`;
		}
		return `${subject}：当前供应商 ${provider} 不支持 ${gaps.join("、")}，请去除供应商指定（省略 provider 参数）后重试；若仍需使用该供应商，以下调整须同时做到：${recoveryActionsForGaps(gaps).join("；")}。`;
	}
	if (provider !== undefined && unavailableProviders.length > 0) {
		const hint = alternatives.length > 0
			? `可改用支持本次请求的供应商：${alternatives.join("、")}，或不传 provider 走默认链。`
			: "当前链上没有其他支持本次请求的可用供应商，请省略 provider 并检查参数或链配置。";
		return `${subject}：没有可用供应商，当前链上的 ${provider} 实例均不可用（未启用或凭证、账号未配置完整），修改本次参数重试无效。${hint}`;
	}
	if (provider !== undefined) {
		const hint = alternatives.length > 0
			? `当前链上兼容本次请求的供应商：${alternatives.join("、")}，请改用其中之一或省略 provider。`
			: "当前链上没有兼容本次请求的可用供应商，请省略 provider 并检查参数或链配置。";
		return `${subject}：当前链上没有 ${provider} 供应商的实例，指定 provider="${provider}" 无法调用（${operationLabel}只从对应链的供应商中筛选）。${hint}`;
	}
	if (prefiltered.length > 0) {
		const extra = unavailableProviders.length > 0 ? "另有供应商实例当前不可用。" : "";
		const perProvider = prefiltered.map((item) => {
			if (item.gaps.some((gap) => CAPABILITY_GAPS.has(gap))) {
				return `${item.provider} 不支持该操作能力，需改用支持该能力的供应商`;
			}
			return `${item.provider} 需同时做到：${recoveryActionsForGaps(item.gaps).join("；")}`;
		});
		return `${subject}：没有可用供应商；以下供应商在预筛阶段跳过（未发请求）：${formatPrefiltered(prefiltered)}。可调整参数使下列任一供应商参与（满足其中一家即可）：${perProvider.join("；")}。${extra}`;
	}
	return `${subject}：没有可用供应商，请运行 /search 查看配置`;
}

/** 搜索服务：按链调用适配器，供应商业务失败也参与换实例。 */
export class SearchService {
	private readonly config: LoadedConfig;
	private readonly client: HttpClient;
	private readonly adapters: Partial<Record<PresetId, SearchAdapter>>;
	private readonly instances: Map<string, ResolvedInstance>;

	constructor(
		config: LoadedConfig,
		client: HttpClient,
		adapters: Partial<Record<PresetId, SearchAdapter>> = ADAPTERS,
	) {
		this.config = config;
		this.client = client;
		this.adapters = adapters;
		this.instances = new Map(config.instances.map((instance) => [instance.id, instance]));
	}

	async search(request: SearchRequest): Promise<SearchResponse> {
		const { params, notes: paramNotes } = normalizeParams(this.config, request);
		const { chain, skipped, prefiltered } = this.resolveChain(
			request,
			"search",
			(instance) => this.adapterFor(instance).unsupported(params, instance),
		);
		const response = await this.client.execute(
			chain,
			(instance) => this.adapterFor(instance).buildSearch(instance, params),
			{ signal: request.signal, skipped, prefiltered },
			(result) => this.adapterFor(this.instanceOf(result.instance)).checkSearch?.(result, params),
		);
		const instance = this.instanceOf(response.instance);
		const output = this.adapterFor(instance).mapSearch(response, params);
		const degraded = response.degraded === true;
		const results = uniqueByUrl(output.hits, params.limit).map((hit) => ({
			...hit,
			instance: instance.id,
			providerUsed: instance.preset.id,
			...(degraded ? { degraded } : {}),
		}));
		return {
			results,
			answer: output.answer,
			instance: instance.id,
			providerUsed: instance.preset.id,
			degraded,
			notes: [...paramNotes, ...(output.notes ?? []), ...prefilterNotes(prefiltered)],
			skipped: response.skipped ?? skipped,
			attempts: response.attempts ?? [],
			requestId: response.requestId,
			rateLimit: output.rateLimit,
		};
	}

	async extract(request: ExtractRequest): Promise<ExtractResponse> {
		const url = normalizeUrl(request.url);
		const format = request.format ?? (request.schema === undefined ? "markdown" : "json");
		if (format === "json" && request.schema === undefined) {
			throw requestError("format json 需要 schema");
		}
		if (request.schema !== undefined && format !== "json") {
			throw requestError("schema 只能与 format=json 一起使用");
		}

		const params: ExtractParams = { url, format };
		if (request.schema !== undefined) params.schema = request.schema;

		const { chain, skipped, prefiltered } = this.resolveChain(request, format, (instance) =>
			this.fetchGap(instance, params),
		);
		const response = await this.client.execute(
			chain,
			(instance) => this.adapterFor(instance).buildExtract(instance, params),
			{ signal: request.signal, skipped, prefiltered },
			(result) => this.adapterFor(this.instanceOf(result.instance)).checkExtract?.(result, params),
		);
		const instance = this.instanceOf(response.instance);
		const output = this.adapterFor(instance).mapExtract(response, params);
		const attempts = response.attempts ?? [];
		return {
			url,
			title: output.title,
			format,
			content: format === "text" && output.format === "markdown" ? toPlainText(output.content) : output.content,
			instance: instance.id,
			providerUsed: instance.preset.id,
			degraded: response.degraded === true,
			notes: prefilterNotes(prefiltered),
			skipped: response.skipped ?? skipped,
			attempts,
			unattempted: response.unattempted ?? chain.slice(attempts.length + 1).map((id) => ({ instance: id, provider: this.instanceOf(id).preset.id })),
			requestId: response.requestId,
			rateLimit: response.rateLimit,
		};
	}

	async map(request: MapRequest): Promise<MapResponse> {
		const url = normalizeUrl(request.url);
		const limit = request.limit ?? DEFAULT_MAP_LIMIT;
		if (!Number.isInteger(limit) || limit < 1 || limit > MAX_MAP_LIMIT) {
			throw requestError(`limit 必须是 1 到 ${MAX_MAP_LIMIT} 的整数`);
		}

		const params: MapParams = { url, limit };
		const instructions = request.instructions?.trim();
		if (instructions) params.instructions = instructions;

		const { chain, skipped, prefiltered } = this.resolveChain(request, "map", (instance) =>
			this.mapGap(instance),
		);
		const response = await this.client.execute(
			chain,
			(instance) => this.adapterFor(instance).buildMap(instance, params),
			{ signal: request.signal, skipped, prefiltered },
			(result) => this.adapterFor(this.instanceOf(result.instance)).checkMap?.(result, params),
		);
		const instance = this.instanceOf(response.instance);
		const output = this.adapterFor(instance).mapSite(response, params);
		return {
			url,
			links: uniqueByUrl(output.links, limit),
			instance: instance.id,
			providerUsed: instance.preset.id,
			degraded: response.degraded === true,
			notes: [...(output.notes ?? []), ...prefilterNotes(prefiltered)],
			skipped: response.skipped ?? skipped,
			attempts: response.attempts ?? [],
			requestId: response.requestId,
			rateLimit: response.rateLimit,
		};
	}

	/** 实例凭证冷却状态，供设置面板显示；pool 模式不在插件侧建池，返回空数组。 */
	poolState(instanceId: string): KeyState[] {
		return this.client.poolState(instanceId);
	}

	/** 实例剩余冷却秒数（包含凭证池与无池实例），供面板与状态命令显示。 */
	cooldownSecondsLeft(instanceId: string): number {
		return this.client.cooldownSecondsLeft(instanceId);
	}

	/** 实例测试只调用目标实例；工具调用只在当前操作的有效链内筛选。 */
	private resolveChain(
		request: ServiceRoute,
		operation: ToolOperation,
		capability: (instance: ResolvedInstance) => string[],
	): ResolvedChain {
		if (request.instance !== undefined) {
			const instance = this.instanceOf(request.instance);
			const unavailable = this.unavailableReason(instance, operation);
			if (unavailable) throw new ToolRequestError("实例不可用", `实例不可用：${instance.id}（${unavailable}）`);
			const unsupported = capability(instance);
			if (unsupported.length > 0) {
				throw new ToolRequestError(`实例不支持 ${unsupported.join("、")}`, `实例 ${instance.id} 不支持 ${unsupported.join("、")}`);
			}
			return { chain: [instance.id], skipped: [], prefiltered: [] };
		}

		const ids = operation === "search" ? this.config.searchChain : this.config.fetchChain;
		const tool = operation === "search" ? "web-search" : operation === "map" ? "web-map" : "web-fetch";
		const operationLabel = operation === "search" ? "搜索" : operation === "map" ? "站点地图" : "抓取";
		const provider = request.provider === undefined || request.provider.trim() === "" ? undefined : request.provider;
		// 替代供应商推荐看当前操作链全集，不受本次显式 provider 限制。
		const compatibleProviders: PresetId[] = [];
		for (const id of ids) {
			const instance = this.instanceOf(id);
			if (this.unavailableReason(instance, operation) !== undefined) continue;
			if (capability(instance).length > 0) continue;
			if (!compatibleProviders.includes(instance.preset.id)) compatibleProviders.push(instance.preset.id);
		}

		const chain: string[] = [];
		const skipped: string[] = [];
		const prefiltered: PrefilteredSkip[] = [];
		const unavailableProviders: PresetId[] = [];
		for (const id of ids) {
			const instance = this.instanceOf(id);
			if (provider !== undefined && instance.preset.id !== provider) continue;
			const unavailable = this.unavailableReason(instance, operation);
			if (unavailable) {
				skipped.push(`已跳过 ${id}：${unavailable}`);
				if (!unavailableProviders.includes(instance.preset.id)) unavailableProviders.push(instance.preset.id);
				continue;
			}
			const unsupported = capability(instance);
			if (unsupported.length > 0) {
				skipped.push(`已跳过 ${id}：不支持 ${unsupported.join("、")}`);
				const entry = prefiltered.find((item) => item.provider === instance.preset.id);
				if (entry) {
					for (const gap of unsupported) {
						if (!entry.gaps.includes(gap)) entry.gaps.push(gap);
					}
				} else {
					prefiltered.push({ provider: instance.preset.id, gaps: [...unsupported] });
				}
				continue;
			}
			chain.push(id);
		}

		if (chain.length === 0) {
			const subject = provider ? `${tool}（${provider}）` : tool;
			let detail: string;
			if (provider !== undefined) {
				const reason = skipped.join("；") || "当前链上没有该供应商的可用实例";
				detail = `${tool} 的供应商 ${provider} 没有可调用的实例：${reason}`;
			} else {
				const reasons = skipped.length > 0 ? skipped.join("；") : this.config.instances
					.map((instance) => `${instance.id}：${this.unavailableReason(instance, operation) ?? "不在链上"}`)
					.join("；");
				detail = `没有可调用的实例：${reasons || "链为空"}`;
			}
			const message = emptyChainMessage(subject, provider, prefiltered, unavailableProviders, compatibleProviders, operationLabel);
			throw new ToolRequestError(message, detail, prefiltered);
		}
		return { chain, skipped, prefiltered };
	}

	private instanceOf(id: string): ResolvedInstance {
		const instance = this.instances.get(id);
		if (!instance) throw new ToolRequestError("未知实例", `未知实例：${id}`);
		return instance;
	}

	private adapterFor(instance: ResolvedInstance): SearchAdapter {
		const adapter = this.adapters[instance.preset.id];
		if (!adapter) throw new ToolRequestError("缺少供应商适配器", `实例 ${instance.id} 的 ${instance.preset.id} 适配器尚未实现`);
		return adapter;
	}

	/** 没有抓取接口时返回「抓取」，再叠加上游兑现不了的 format。 */
	private fetchGap(instance: ResolvedInstance, params: ExtractParams): string[] {
		const adapter = this.adapterFor(instance);
		const gaps = adapter.capabilities.fetch ? [] : ["抓取"];
		gaps.push(...(adapter.unsupportedExtract?.(params) ?? []));
		return gaps;
	}

	/** 没有站点地图接口时返回「站点地图」。 */
	private mapGap(instance: ResolvedInstance): string[] {
		return this.adapterFor(instance).capabilities.map ? [] : ["站点地图"];
	}

	private unavailableReason(instance: ResolvedInstance, operation: ToolOperation): string | undefined {
		const reason = instanceUnavailableReason(instance, operation);
		if (reason) return reason;
		if (!this.adapters[instance.preset.id]) return `${instance.preset.id} 适配器尚未实现`;
		return undefined;
	}
}
