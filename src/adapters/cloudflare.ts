import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RequestSpec } from "../http.ts";
import type { ExtractOutput, ExtractParams, SearchAdapter, SearchHit, SearchOutput, SearchParams } from "./types.ts";
import { asArray, asRecord, asString, businessFailure, countryGapNote, markdownOnlyExtract, qualityGapNote, rejectUnsupported, sourceModeGapNote, topicGapNote } from "./util.ts";

const MAX_RESULTS = 10;

/** 请求体必须带网关 id；每个账号有名为 default 的网关。 */
const GATEWAY_ID = "default";

/** 域名、时间与答案过滤都没有对应请求字段。 */
function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if (params.domains?.length) names.push("domains");
	if (params.excludeDomains?.length) names.push("excludeDomains");
	if (params.freshness) names.push("freshness");
	if (params.answer) names.push("answer");
	return names;
}

/** Cloudflare 用 success 判成败，错误在 errors[] 里；返回 result 原文。 */
function resultOf(response: ProviderResponse): unknown {
	const body = asRecord(response.data);
	if (!body) throw businessFailure(response, "cloudflare 响应不是 JSON 对象");
	if (body.success === false) {
		const first = asRecord(asArray(body.errors)[0]);
		const code = first?.code;
		const label = code === undefined ? "" : `（${String(code)}）`;
		const message = asString(first?.message) ?? "未知错误";
		throw businessFailure(response, `cloudflare 返回失败${label}：${message}`);
	}
	return body.result;
}

function hitOf(value: unknown): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const description = asString(item.description);
	if (description) hit.snippet = description;
	return hit;
}

/** Cloudflare：Bearer 鉴权，Web Search 搜网页，Browser Rendering 取 markdown 正文。 */
export const cloudflareAdapter: SearchAdapter = {
	preset: "cloudflare",
	capabilities: { search: true, fetch: true },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "cloudflare", unsupportedParams(params));

		const body: Record<string, unknown> = {
			query: params.query,
			limit: Math.min(params.limit, MAX_RESULTS),
			options: { gateway: { id: GATEWAY_ID } },
		};
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const result = asRecord(resultOf(response));
		if (!result || !Array.isArray(result.items)) {
			throw businessFailure(response, "cloudflare 响应缺少 result.items");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const result = asRecord(resultOf(response)) ?? {};
		const hits = asArray(result.items)
			.map((item) => hitOf(item))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const gap = qualityGapNote("cloudflare", params.quality);
		if (gap) notes.push(gap);
		if (params.sourceMode) notes.push(sourceModeGapNote("cloudflare", params.sourceMode));
		const topicGap = topicGapNote("cloudflare", params.topic);
		if (topicGap) notes.push(topicGap);
		const countryGap = countryGapNote("cloudflare", params.country);
		if (countryGap) notes.push(countryGap);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		return { instance, path: "markdown", method: "POST", body: { url: params.url } };
	},

	checkExtract(response: ProviderResponse): void {
		if (!asString(resultOf(response))) {
			throw businessFailure(response, "cloudflare 抓取未返回 markdown", "network");
		}
	},

	mapExtract(response: ProviderResponse): ExtractOutput {
		return { content: asString(resultOf(response)) ?? "" };
	},

	unsupportedExtract: markdownOnlyExtract,
};
