import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	ExtractParams,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
	SearchQuality,
} from "./types.ts";
import { asArray, asNumber, asRecord, asString, businessFailure, markdownOnlyExtract, rejectNoMap, rejectUnsupported, sourceModeGapNote } from "./util.ts";

const MAX_RESULTS = 100;

/** 质量档位映射到 Exa 的搜索类型。 */
const QUALITY_TYPES: Record<SearchQuality, "lite" | "auto" | "deep"> = {
	basic: "lite",
	advanced: "auto",
	deep: "deep",
};

/** 请求正文时按官方 schema 固定 maxAgeHours: 0，正文始终实时抓取。 */
function contentsOf(params: SearchParams): Record<string, unknown> | undefined {
	if (params.contents === "markdown") return { text: true, maxAgeHours: 0 };
	if (params.contents === "summary") return { summary: { query: params.query }, maxAgeHours: 0 };
	return undefined;
}

/** lite 只接受官方列出的参数，contents.maxAgeHours 不在其中，请求正文时省掉 type 按 auto 请求。 */
function qualityType(params: SearchParams): { type?: "lite" | "auto" | "deep"; note?: string } {
	if (params.quality === "basic" && contentsOf(params) !== undefined) {
		return { note: "exa 的 lite 不支持 contents.maxAgeHours，quality=basic 已按 auto 请求" };
	}
	return { type: QUALITY_TYPES[params.quality] };
}

/** 官方 startPublishedDate 的精度是天，按 freshness 回溯固定天数。 */
const FRESHNESS_DAYS = { day: 1, week: 7, month: 30, year: 365 } as const;

/** 搜索结果里没有 answer 字段，答案来自独立的 /answer 端点。 */
function unsupportedParams(params: SearchParams): string[] {
	return params.answer ? ["answer"] : [];
}

function publishedAfter(params: SearchParams, now: number): string | undefined {
	if (!params.freshness) return undefined;
	const days = FRESHNESS_DAYS[params.freshness];
	return new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const summary = asString(item.summary);
	if (summary) hit.snippet = summary;

	if (params.contents === "markdown") {
		const text = asString(item.text);
		if (text) hit.content = text;
	} else if (params.contents === "summary" && summary) {
		hit.content = summary;
	}

	const date = asString(item.publishedDate);
	if (date) hit.date = date;
	const score = asNumber(item.score);
	if (score !== undefined) hit.score = score;
	return hit;
}

/** Exa：x-api-key 鉴权，search 返回 results，contents 按 ids 抓正文。 */
export const exaAdapter: SearchAdapter = {
	preset: "exa",
	capabilities: { search: true, fetch: true, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "exa", unsupportedParams(params));

		const body: Record<string, unknown> = {
			query: params.query,
			numResults: Math.min(params.limit, MAX_RESULTS),
		};
		const type = qualityType(params).type;
		if (type) body.type = type;
		// 官方 category 没有默认值，只有 news 需要显式分类。
		if (params.topic === "news") body.category = "news";
		// userLocation.country 只做结果本地化，不做硬地域过滤；lite 也接受该字段。
		if (params.country) body.userLocation = { country: params.country };
		if (params.domains?.length) body.includeDomains = params.domains;
		if (params.excludeDomains?.length) body.excludeDomains = params.excludeDomains;
		const after = publishedAfter(params, Date.now());
		if (after) body.startPublishedDate = after;
		const contents = contentsOf(params);
		if (contents) body.contents = contents;
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data || !Array.isArray(data.results)) {
			throw businessFailure(response, "exa 响应缺少 results");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = asRecord(response.data) ?? {};
		const hits = asArray(data.results)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const note = qualityType(params).note;
		if (note !== undefined) notes.push(note);
		if (params.sourceMode) notes.push(sourceModeGapNote("exa", params.sourceMode));
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		// Contents 的 HTTP 请求体用 ids 传 URL 或搜索结果里的文档 id。
		// maxAgeHours: 0 让 /contents 始终抓取最新正文，不走缓存。
		const body = { ids: [params.url], text: true, maxAgeHours: 0 };
		return { instance, path: "contents", method: "POST", body };
	},

	checkExtract(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data) throw businessFailure(response, "exa 响应格式无法解析");

		const status = asRecord(asArray(data.statuses)[0]);
		const state = asString(status?.status);
		if (state !== undefined && state !== "success") {
			const reason = asString(status?.error) ?? state;
			throw businessFailure(response, `exa 抓取失败：${reason}`, "network");
		}
		if (!asString(asRecord(asArray(data.results)[0])?.text)) {
			throw businessFailure(response, "exa 抓取未返回正文", "network");
		}
	},

	mapExtract(response: ProviderResponse): ExtractOutput {
		const data = asRecord(response.data) ?? {};
		const first = asRecord(asArray(data.results)[0]) ?? {};
		return { format: "markdown", title: asString(first.title), content: asString(first.text) ?? "" };
	},

	unsupportedExtract: markdownOnlyExtract,

	buildMap(instance) {
		rejectNoMap(instance.id, "exa");
	},

	mapSite() {
		rejectNoMap("exa", "exa");
	},
};
