import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RequestSpec } from "../http.ts";
import type { ExtractOutput, ExtractParams, SearchAdapter, SearchHit, SearchOutput, SearchParams } from "./types.ts";
import { asArray, asRecord, asString, businessFailure, classifyBusinessError, countryGapNote, markdownOnlyExtract, qualityGapNote, rejectNoMap, rejectUnsupported, sourceModeGapNote, topicGapNote } from "./util.ts";

const MAX_RESULTS = 10;

function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if (params.domains?.length) names.push("domains");
	if (params.excludeDomains?.length) names.push("excludeDomains");
	if (params.freshness) names.push("freshness");
	if (params.answer) names.push("answer");
	return names;
}

function envelope(response: ProviderResponse): Record<string, unknown> {
	const body = asRecord(response.data);
	if (!body) throw businessFailure(response, "anysearch 响应不是 JSON 对象");
	if (body.code !== 0) {
		const message = asString(body.message) ?? "未知错误";
		throw businessFailure(response, `anysearch 返回 code=${String(body.code)}：${message}`, classifyBusinessError(message));
	}
	return asRecord(body.data) ?? {};
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const snippet = asString(item.snippet);
	if (snippet) hit.snippet = snippet;
	const content = params.contents === "none" ? undefined : asString(item.content);
	if (content) hit.content = content;
	return hit;
}

/** AnySearch：默认匿名，按信封里的 code 判成败，正文随搜索结果一起返回。 */
export const anysearchAdapter: SearchAdapter = {
	preset: "anysearch",
	capabilities: { search: true, fetch: true, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "anysearch", unsupportedParams(params));
		const body: Record<string, unknown> = {
			query: params.query,
			max_results: Math.min(params.limit, MAX_RESULTS),
		};
		if (params.contents === "markdown") body.format = "markdown";
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = envelope(response);
		if (!Array.isArray(data.results)) {
			throw businessFailure(response, "anysearch 响应缺少 results");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = envelope(response);
		const hits = asArray(data.results)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		if (params.limit > MAX_RESULTS) notes.push(`anysearch 每次最多 ${MAX_RESULTS} 条，已从 ${params.limit} 条裁剪`);
		const gap = qualityGapNote("anysearch", params.quality);
		if (gap) notes.push(gap);
		if (params.sourceMode) notes.push(sourceModeGapNote("anysearch", params.sourceMode));
		const topicGap = topicGapNote("anysearch", params.topic);
		if (topicGap) notes.push(topicGap);
		const countryGap = countryGapNote("anysearch", params.country);
		if (countryGap) notes.push(countryGap);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		return { instance, path: "extract", method: "POST", body: { url: params.url } };
	},

	checkExtract(response: ProviderResponse): void {
		const data = envelope(response);
		if (!asString(data.content)) {
			throw businessFailure(response, "anysearch 提取未返回正文", "network");
		}
	},

	mapExtract(response: ProviderResponse): ExtractOutput {
		const data = envelope(response);
		return { format: "markdown", title: asString(data.title), content: asString(data.content) ?? "" };
	},

	unsupportedExtract: markdownOnlyExtract,

	buildMap(instance) {
		rejectNoMap(instance.id, "anysearch");
	},

	mapSite() {
		rejectNoMap("anysearch", "anysearch");
	},
};
