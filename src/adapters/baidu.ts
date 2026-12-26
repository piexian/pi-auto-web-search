import type { ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse, type RequestSpec } from "../http.ts";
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
	rejectNoMap,
	rejectUnsupported,
	sourceModeGapNote,
	topicGapNote,
} from "./util.ts";

const SEARCH_SOURCE = "baidu_search_v2";
const MAX_QUERY_CHARS = 72;
const HAN_CHARACTER = /\p{Script=Han}/u;
const FRESHNESS_PAGE_TIME: Record<Freshness, { gte: string; lte: string }> = {
	day: { gte: "now-1d/d", lte: "now/d" },
	week: { gte: "now-1w/d", lte: "now/d" },
	month: { gte: "now-1M/d", lte: "now/d" },
	year: { gte: "now-1y/d", lte: "now/d" },
};

function textOf(value: unknown): string | undefined {
	if (typeof value === "string" || typeof value === "number") {
		const text = String(value).trim();
		return text || undefined;
	}
	const record = asRecord(value);
	return asString(record?.message) ?? asString(record?.detail) ?? asString(record?.code);
}

function queryCharCount(query: string): number {
	let count = 0;
	for (const character of query) count += HAN_CHARACTER.test(character) ? 2 : 1;
	return count;
}

function rejectLongQuery(instance: ResolvedInstance, query: string): void {
	const count = queryCharCount(query);
	if (count <= MAX_QUERY_CHARS) return;
	throw new ProviderError({
		instance: instance.id,
		code: "invalidRequest",
		message: `baidu query 超过 ${MAX_QUERY_CHARS} 字符限制（当前 ${count}）`,
	});
}

function bodyOf(response: ProviderResponse): Record<string, unknown> {
	const body = asRecord(response.data);
	if (!body) throw businessFailure(response, "baidu 响应不是 JSON 对象");
	return body;
}

function checkBusiness(response: ProviderResponse, body: Record<string, unknown>): void {
	const code = textOf(body.code);
	const error = textOf(body.error);
	const message = textOf(body.message);
	const codeFailed = body.code !== undefined && body.code !== null && code !== "0";
	const errorFailed = body.error !== undefined && body.error !== null && (error !== undefined || typeof body.error === "object");
	const messageFailed = body.message !== undefined && body.message !== null && (message !== undefined || typeof body.message === "object");
	if (!codeFailed && !errorFailed && !messageFailed) return;

	const classification = classifyBusinessError([code, error, message].filter(Boolean).join(" "));
	const suffix = code ? `（${code}）` : "";
	const detail = message ? `：${message}` : "";
	throw businessFailure(response, `baidu 返回业务失败${suffix}${detail}`, classification);
}

function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if (params.answer) names.push("answer");
	if (params.contents === "markdown") names.push("contents=markdown");
	return names;
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const content = asString(item.content);
	if (content && params.contents !== "none") {
		hit.snippet = content;
		hit.content = content;
	}
	const date = asString(item.date);
	if (date) hit.date = date;
	return hit;
}

function firstResult(data: Record<string, unknown>): Record<string, unknown> | undefined {
	return asRecord(asArray(data.results)[0]);
}

function extractContent(data: Record<string, unknown>): string | undefined {
	return asString(firstResult(data)?.content);
}

/** 百度千帆 AI Search：Bearer 鉴权，搜索和抓取均使用官方 v2 POST 接口。 */
export const baiduAdapter: SearchAdapter = {
	preset: "baidu",
	capabilities: { search: true, fetch: true, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "baidu", unsupportedParams(params));
		rejectLongQuery(instance, params.query);

		const body: Record<string, unknown> = {
			messages: [{ role: "user", content: params.query }],
			search_source: SEARCH_SOURCE,
			resource_type_filter: [{ type: "web", top_k: params.limit }],
		};
		const searchFilter: Record<string, unknown> = {};
		if (params.domains?.length) searchFilter.match = { site: params.domains };
		if (params.excludeDomains?.length) body.block_websites = params.excludeDomains;
		if (params.freshness) searchFilter.range = { page_time: FRESHNESS_PAGE_TIME[params.freshness] };
		if (Object.keys(searchFilter).length > 0) body.search_filter = searchFilter;
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const body = bodyOf(response);
		checkBusiness(response, body);
		if (!Array.isArray(body.references)) throw businessFailure(response, "baidu 响应缺少 references");
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const body = bodyOf(response);
		const hits = asArray(body.references)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		if (params.quality !== "basic") notes.push(`baidu 没有质量参数，quality=${params.quality} 已按默认深度请求`);
		if (params.sourceMode) notes.push(sourceModeGapNote("baidu", params.sourceMode));
		const topicNote = topicGapNote("baidu", params.topic);
		if (topicNote) notes.push(topicNote);
		const countryNote = countryGapNote("baidu", params.country);
		if (countryNote) notes.push(countryNote);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		const format = params.format === "text" ? "text" : "markdown";
		return {
			instance,
			path: "fetch",
			method: "POST",
			body: { urls: [params.url], content: { format } },
		};
	},

	checkExtract(response: ProviderResponse): void {
		const body = bodyOf(response);
		checkBusiness(response, body);
		const failedResults = body.failed_results;
		if (Array.isArray(failedResults) ? failedResults.length > 0 : failedResults !== undefined && failedResults !== null) {
			throw businessFailure(response, "baidu 抓取返回 failed_results", "network");
		}
		if (extractContent(body) === undefined) throw businessFailure(response, "baidu 抓取未返回正文", "network");
	},

	mapExtract(response: ProviderResponse, params: ExtractParams): ExtractOutput {
		const body = bodyOf(response);
		const result = firstResult(body);
		return {
			format: params.format,
			title: asString(result?.title),
			content: asString(result?.content) ?? "",
		};
	},

	unsupportedExtract(params) {
		return params.format === "markdown" || params.format === "text" ? [] : [params.format];
	},

	buildMap(instance) {
		rejectNoMap(instance.id, "baidu");
	},

	mapSite() {
		rejectNoMap("baidu", "baidu");
	},
};
