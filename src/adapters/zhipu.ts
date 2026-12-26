import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	ExtractParams,
	Freshness,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
} from "./types.ts";
import {
	asArray,
	asRecord,
	asString,
	businessFailure,
	classifyBusinessError,
	countryGapNote,
	markdownOnlyExtract,
	qualityGapNote,
	rejectNoMap,
	rejectUnsupported,
	sourceModeGapNote,
	topicGapNote,
} from "./util.ts";

const MAX_RESULTS = 50;
const MAX_QUERY_LENGTH = 70;
const SEARCH_ENGINE = "search_std";
const RECENCY_FILTERS: Record<Freshness | "noLimit", string> = {
	day: "oneDay",
	week: "oneWeek",
	month: "oneMonth",
	year: "oneYear",
	noLimit: "noLimit",
};

/** 智谱只接受一个包含域名，不支持排除域名、Markdown 正文或整理答案。 */
function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if ((params.domains?.length ?? 0) > 1) names.push("多个 domains");
	if (params.excludeDomains?.length) names.push("excludeDomains");
	if (params.answer) names.push("answer");
	if (params.contents === "markdown") names.push("contents=markdown");
	if (params.query.length > MAX_QUERY_LENGTH) names.push(`query 超过 ${MAX_QUERY_LENGTH} 个字符`);
	return names;
}

function contentSizeOf(params: SearchParams): string | undefined {
	if (params.contents === "summary") return "medium";
	return undefined;
}

function valueText(value: unknown): string | undefined {
	if (typeof value === "string" && value.trim()) return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
}

function businessErrorOf(data: Record<string, unknown> | undefined): { code?: string; message: string } | undefined {
	if (!data) return undefined;

	const nested = asRecord(data.error);
	if (nested) {
		return {
			code: valueText(nested.code),
			message: asString(nested.message) ?? "未知错误",
		};
	}
	const error = asString(data.error);
	if (error) return { message: error };

	const code = valueText(data.code);
	const message = asString(data.message);
	if (code && message && !Array.isArray(data.search_result) && !asRecord(data.reader_result)) {
		return { code, message };
	}
	return undefined;
}

function checkBusinessError(response: ProviderResponse, data: Record<string, unknown> | undefined): void {
	const error = businessErrorOf(data);
	if (!error) return;
	const detail = error.code ? `zhipu 返回 ${error.code}：${error.message}` : `zhipu 返回：${error.message}`;
	throw businessFailure(response, detail, classifyBusinessError(`${error.code ?? ""} ${error.message}`));
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	const url = asString(item?.link);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item?.title) ?? url, url };
	const content = asString(item?.content);
	if (content) {
		hit.snippet = content;
		if (params.contents !== "none") hit.content = content;
	}
	const date = asString(item?.publish_date);
	if (date) hit.date = date;
	return hit;
}

/** 智谱 Web Search 与 Reader：Bearer 鉴权，Reader 按请求格式返回 Markdown 或 text。 */
export const zhipuAdapter: SearchAdapter = {
	preset: "zhipu",
	capabilities: { search: true, fetch: true, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "zhipu", unsupportedParams(params));

		const body: Record<string, unknown> = {
			search_query: params.query,
			search_engine: SEARCH_ENGINE,
			search_intent: false,
			count: Math.min(params.limit, MAX_RESULTS),
			search_recency_filter: RECENCY_FILTERS[params.freshness ?? "noLimit"],
		};
		const domain = params.domains?.[0];
		if (domain) body.search_domain_filter = domain;
		const contentSize = contentSizeOf(params);
		if (contentSize) body.content_size = contentSize;
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = asRecord(response.data);
		checkBusinessError(response, data);
		if (!data || !Array.isArray(data.search_result)) {
			throw businessFailure(response, "zhipu 响应缺少 search_result");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = asRecord(response.data) ?? {};
		const hits = asArray(data.search_result)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const qualityGap = qualityGapNote("zhipu", params.quality);
		if (qualityGap) notes.push(qualityGap);
		if (params.sourceMode) notes.push(sourceModeGapNote("zhipu", params.sourceMode));
		const topicGap = topicGapNote("zhipu", params.topic);
		if (topicGap) notes.push(topicGap);
		const countryGap = countryGapNote("zhipu", params.country);
		if (countryGap) notes.push(countryGap);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		return { instance, path: "reader", method: "POST", body: { url: params.url, no_cache: true, return_format: params.format } };
	},

	checkExtract(response: ProviderResponse): void {
		const data = asRecord(response.data);
		checkBusinessError(response, data);
		const result = asRecord(data?.reader_result);
		if (!result) throw businessFailure(response, "zhipu 抓取响应缺少 reader_result");
		if (!asString(result.content)) throw businessFailure(response, "zhipu 抓取未返回正文", "network");
	},

	mapExtract(response: ProviderResponse, params: ExtractParams): ExtractOutput {
		const result = asRecord(asRecord(response.data)?.reader_result) ?? {};
		return { format: params.format, title: asString(result.title), content: asString(result.content) ?? "" };
	},

	unsupportedExtract: markdownOnlyExtract,

	buildMap(instance) {
		rejectNoMap(instance.id, "zhipu");
	},

	mapSite() {
		rejectNoMap("zhipu", "zhipu");
	},
};
