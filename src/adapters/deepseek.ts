import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RequestSpec } from "../http.ts";
import type { ExtractOutput, ExtractParams, SearchAdapter, SearchHit, SearchOutput, SearchParams } from "./types.ts";
import { asArray, asNumber, asRecord, asString, businessFailure, countryGapNote, markdownOnlyExtract, qualityGapNote, rejectNoMap, rejectUnsupported, sourceModeGapNote, topicGapNote } from "./util.ts";

const MAX_RESULTS = 50;

/** 官方只接受 query、count、need_content 三个搜索字段，域名与时间过滤靠 query 操作符。 */
function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if (params.domains?.length) names.push("domains");
	if (params.excludeDomains?.length) names.push("excludeDomains");
	if (params.freshness) names.push("freshness");
	if (params.answer) names.push("answer");
	return names;
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const summary = asString(item.summary);
	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const snippet = asString(item.snippet);
	if (snippet) hit.snippet = snippet;

	if (params.contents !== "none") {
		const content = params.contents === "markdown" ? asString(item.content) : undefined;
		const body = content ?? summary;
		if (body) hit.content = body;
	}

	const date = asString(item.date);
	if (date) hit.date = date;
	const score = asNumber(item.rerank_score);
	if (score !== undefined) hit.score = score;
	return hit;
}

/** DeepSeek：Bearer 鉴权，搜索按 results 映射，fetch 返回 markdown 正文。 */
export const deepseekAdapter: SearchAdapter = {
	preset: "deepseek",
	capabilities: { search: true, fetch: true, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "deepseek", unsupportedParams(params));

		const body: Record<string, unknown> = {
			query: params.query,
			count: Math.min(params.limit, MAX_RESULTS),
			need_content: params.contents === "markdown",
		};
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data || !Array.isArray(data.results)) {
			throw businessFailure(response, "deepseek 响应缺少 results");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = asRecord(response.data) ?? {};
		const hits = asArray(data.results)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const gap = qualityGapNote("deepseek", params.quality);
		if (gap) notes.push(gap);
		if (params.sourceMode) notes.push(sourceModeGapNote("deepseek", params.sourceMode));
		const topicGap = topicGapNote("deepseek", params.topic);
		if (topicGap) notes.push(topicGap);
		const countryGap = countryGapNote("deepseek", params.country);
		if (countryGap) notes.push(countryGap);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		return { instance, path: "fetch", method: "POST", body: { url: params.url } };
	},

	checkExtract(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data || !asString(data.content)) {
			throw businessFailure(response, "deepseek 抓取未返回正文", "network");
		}
	},

	mapExtract(response: ProviderResponse): ExtractOutput {
		const data = asRecord(response.data) ?? {};
		return { format: "markdown", title: asString(data.title), content: asString(data.content) ?? "" };
	},

	unsupportedExtract: markdownOnlyExtract,

	buildMap(instance) {
		rejectNoMap(instance.id, "deepseek");
	},

	mapSite() {
		rejectNoMap("deepseek", "deepseek");
	},
};
