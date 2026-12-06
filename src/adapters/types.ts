import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RateLimitInfo, RequestSpec } from "../http.ts";
import type { PresetId } from "../presets.ts";

export type Freshness = "day" | "week" | "month" | "year";

export type ContentsMode = "none" | "summary" | "markdown";

/** 统一质量档位；各适配器映射到供应商自己的深度字段。 */
export type SearchQuality = "basic" | "advanced" | "deep";

export const SEARCH_QUALITIES: readonly SearchQuality[] = ["basic", "advanced", "deep"];

/** 统一信源范围；腾讯对应官方 Mode 0/1/2，与搜索深度无关。 */
export type SourceMode = "public" | "authoritative" | "mixed";

export const SOURCE_MODES: readonly SourceMode[] = ["public", "authoritative", "mixed"];

/** 统一主题；general 与不传等价，news 映射到各供应商的新闻入口。 */
export type Topic = "general" | "news";

export const TOPICS: readonly Topic[] = ["general", "news"];

/** 与供应商无关的搜索参数；limit、quality、sourceMode、topic 与 country 已由 search-service 规范化。 */
export interface SearchParams {
	query: string;
	limit: number;
	quality: SearchQuality;
	sourceMode?: SourceMode;
	topic?: Topic;
	/** 结果地区偏好，ISO 3166-1 alpha-2 两字母大写；只影响排序偏置，不做硬地域过滤。 */
	country?: string;
	domains?: string[];
	excludeDomains?: string[];
	freshness?: Freshness;
	contents?: ContentsMode;
	answer?: boolean;
}

/** 供应商返回的单条结果。 */
export interface SearchHit {
	title: string;
	url: string;
	snippet?: string;
	content?: string;
	date?: string;
	score?: number;
}

/** 统一结果；instance、providerUsed 与 degraded 由 search-service 补齐。 */
export interface SearchResult extends SearchHit {
	instance: string;
	providerUsed: PresetId;
	degraded?: boolean;
}

export interface SearchOutput {
	hits: SearchHit[];
	answer?: string;
	notes?: string[];
	rateLimit?: RateLimitInfo;
}

/** web-fetch 可请求的输出格式。 */
export const FETCH_FORMATS = ["markdown", "text", "html", "json", "links"] as const;

export type FetchOutputFormat = (typeof FETCH_FORMATS)[number];

/** 与供应商无关的抓取参数；url、format 与 schema 已由 search-service 规范化。 */
export interface ExtractParams {
	url: string;
	format: FetchOutputFormat;
	schema?: Record<string, unknown>;
}

export interface ExtractOutput {
	/** 供应商实际返回的正文格式。 */
	format: FetchOutputFormat;
	title?: string;
	content: string;
}

/** 与供应商无关的站点地图参数；url 与 limit 已由 search-service 规范化。 */
export interface MapParams {
	url: string;
	limit: number;
	instructions?: string;
}

export interface MapLink {
	url: string;
	title?: string;
	description?: string;
}

export interface MapOutput {
	links: MapLink[];
	notes?: string[];
}

/** 供应商支持的能力；没有抓取或站点地图接口的供应商会在对应链上被跳过。 */
export interface AdapterCapabilities {
	search: boolean;
	fetch: boolean;
	map: boolean;
}

/** 一家供应商的请求构造、业务校验与响应映射。 */
export interface SearchAdapter {
	readonly preset: PresetId;
	readonly capabilities: AdapterCapabilities;
	/** 当前实例无法兑现的搜索参数；search-service 据此跳过实例。 */
	unsupported(params: SearchParams, instance: ResolvedInstance): string[];
	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec;
	/** HTTP 200 里的业务失败在这里抛 ProviderError。 */
	checkSearch?(response: ProviderResponse, params: SearchParams): void;
	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput;
	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec;
	checkExtract?(response: ProviderResponse, params: ExtractParams): void;
	mapExtract(response: ProviderResponse, params: ExtractParams): ExtractOutput;
	/** 该供应商无法兑现的抓取格式；search-service 据此跳过实例。 */
	unsupportedExtract?(params: ExtractParams): string[];
	buildMap(instance: ResolvedInstance, params: MapParams): RequestSpec;
	checkMap?(response: ProviderResponse, params: MapParams): void;
	mapSite(response: ProviderResponse, params: MapParams): MapOutput;
}
