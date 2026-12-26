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

const DEFAULT_LIMIT = 5;
const MAX_RESULTS = 20;
const MAX_SITES = 5;
const FRESHNESS_DAYS: Record<Freshness, number> = { day: 1, week: 7, month: 30, year: 365 };

function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if (params.excludeDomains?.length) names.push("excludeDomains");
	if ((params.domains?.length ?? 0) > MAX_SITES) names.push(`超过 ${MAX_SITES} 个 domains`);
	if (params.answer) names.push("answer");
	return names;
}

function dateText(date: Date): string {
	return date.toISOString().slice(0, 10);
}

function timeWindowOf(freshness: Freshness): { start: string; end: string } {
	const end = new Date();
	const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - FRESHNESS_DAYS[freshness]));
	return { start: dateText(start), end: dateText(end) };
}

function responseBody(response: ProviderResponse): Record<string, unknown> {
	const data = asRecord(response.data);
	if (!data) throw businessFailure(response, "kimi 响应不是 JSON 对象");

	const error = asRecord(data.error);
	if (error) {
		const type = asString(error.type);
		const code = asString(error.code);
		const message = asString(error.message) ?? "未知错误";
		const label = [type, code].filter(Boolean).join("/");
		throw businessFailure(
			response,
			`kimi 返回失败${label ? `（${label}）` : ""}：${message}`,
			classifyBusinessError(`${type ?? ""} ${code ?? ""} ${message}`),
		);
	}

	return data;
}

function chunksText(value: unknown): string | undefined {
	const chunks = asArray(value)
		.map((chunk) => asString(asRecord(chunk)?.text))
		.filter((text): text is string => text !== undefined);
	return chunks.length > 0 ? chunks.join("\n\n") : undefined;
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const snippet = asString(item.snippet);
	if (snippet) hit.snippet = snippet;

	if (params.contents === "markdown") {
		const content = chunksText(item.chunks);
		if (content) hit.content = content;
	} else if (params.contents !== "none" && snippet) {
		hit.content = snippet;
	}

	const date = asString(item.date);
	if (date) hit.date = date;
	return hit;
}

/** Kimi：Bearer 鉴权，Search Pro 返回 search_results，Fetch 返回 Markdown。 */
export const kimiAdapter: SearchAdapter = {
	preset: "kimi",
	capabilities: { search: true, fetch: true, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "kimi", unsupportedParams(params));

		const body: Record<string, unknown> = {
			text_query: params.query,
			limit: Math.min(params.limit ?? DEFAULT_LIMIT, MAX_RESULTS),
		};
		if (params.domains?.length) body.sites = params.domains;
		if (params.freshness) body.time_window = timeWindowOf(params.freshness);
		return { instance, operation: "search", path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = responseBody(response);
		if (!Array.isArray(data.search_results)) {
			throw businessFailure(response, "kimi 响应缺少 search_results");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = responseBody(response);
		const hits = asArray(data.search_results)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const qualityGap = qualityGapNote("kimi", params.quality);
		if (qualityGap) notes.push(qualityGap);
		if (params.sourceMode) notes.push(sourceModeGapNote("kimi", params.sourceMode));
		const topicGap = topicGapNote("kimi", params.topic);
		if (topicGap) notes.push(topicGap);
		const countryGap = countryGapNote("kimi", params.country);
		if (countryGap) notes.push(countryGap);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		return { instance, operation: "fetch", path: "fetch", method: "POST", body: { url: params.url } };
	},

	checkExtract(response: ProviderResponse): void {
		const data = responseBody(response);
		if (!asString(data.markdown)) {
			throw businessFailure(response, "kimi 抓取未返回 Markdown 正文", "network");
		}
	},

	mapExtract(response: ProviderResponse): ExtractOutput {
		const data = responseBody(response);
		return { format: "markdown", title: asString(data.title), content: asString(data.markdown) ?? "" };
	},

	unsupportedExtract: markdownOnlyExtract,

	buildMap(instance) {
		rejectNoMap(instance.id, "kimi");
	},

	mapSite() {
		rejectNoMap("kimi", "kimi");
	},
};
