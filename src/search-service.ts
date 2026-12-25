import { instanceUnavailableReason, type LoadedConfig, type ResolvedInstance, type ToolOperation } from "./config.ts";
import { ProviderError, type HttpClient, type ProviderAttempt, type ProviderSkip, type RateLimitInfo } from "./http.ts";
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
}

/** 公共说明单独构造，本地诊断仍由 Error.message 保存。 */
export class ToolRequestError extends ProviderError {
	readonly publicMessage: string;

	constructor(publicMessage: string, detail = publicMessage) {
		super({ instance: "", code: "invalidRequest", message: detail });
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
	if (value === undefined) return undefined;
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
		const { chain, skipped } = this.resolveChain(
			request,
			"search",
			(instance) => this.adapterFor(instance).unsupported(params, instance),
		);
		const response = await this.client.execute(
			chain,
			(instance) => this.adapterFor(instance).buildSearch(instance, params),
			{ signal: request.signal, skipped },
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
			notes: [...paramNotes, ...(output.notes ?? [])],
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

		const { chain, skipped } = this.resolveChain(request, format, (instance) =>
			this.fetchGap(instance, params),
		);
		const response = await this.client.execute(
			chain,
			(instance) => this.adapterFor(instance).buildExtract(instance, params),
			{ signal: request.signal, skipped },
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
			notes: [],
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

		const { chain, skipped } = this.resolveChain(request, "map", (instance) =>
			this.mapGap(instance),
		);
		const response = await this.client.execute(
			chain,
			(instance) => this.adapterFor(instance).buildMap(instance, params),
			{ signal: request.signal, skipped },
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
			notes: output.notes ?? [],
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
				throw new ToolRequestError("实例不支持本次请求", `实例 ${instance.id} 不支持 ${unsupported.join("、")}`);
			}
			return { chain: [instance.id], skipped: [] };
		}

		const ids = operation === "search" ? this.config.searchChain : this.config.fetchChain;
		const chain: string[] = [];
		const skipped: string[] = [];
		const gaps = new Set<string>();
		for (const id of ids) {
			const instance = this.instanceOf(id);
			if (request.provider !== undefined && instance.preset.id !== request.provider) continue;
			const unavailable = this.unavailableReason(instance, operation);
			if (unavailable) {
				skipped.push(`已跳过 ${id}：${unavailable}`);
				continue;
			}
			const unsupported = capability(instance);
			if (unsupported.length > 0) {
				for (const gap of unsupported) gaps.add(gap);
				skipped.push(`已跳过 ${id}：不支持 ${unsupported.join("、")}`);
				continue;
			}
			chain.push(id);
		}

		if (chain.length === 0) {
			const tool = operation === "search" ? "web-search" : operation === "map" ? "web-map" : "web-fetch";
			const subject = request.provider ? `${tool}（${request.provider}）` : tool;
			const message = gaps.size > 0
				? `${subject}：当前可用供应商不支持 ${[...gaps].join("、")}`
				: `${subject}：没有可用供应商，请运行 /search 查看配置`;
			if (request.provider !== undefined) {
				const reason = skipped.join("；") || "当前链上没有该供应商的可用实例";
				throw new ToolRequestError(message, `${tool} 的供应商 ${request.provider} 没有可调用的实例：${reason}`);
			}
			const reasons = skipped.length > 0 ? skipped.join("；") : this.config.instances
				.map((instance) => `${instance.id}：${this.unavailableReason(instance, operation) ?? "不在链上"}`)
				.join("；");
			throw new ToolRequestError(message, `没有可调用的实例：${reasons || "链为空"}`);
		}
		return { chain, skipped };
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
