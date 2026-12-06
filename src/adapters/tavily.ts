import type { ResolvedInstance } from "../config.ts";
import type { ProviderResponse, RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	ExtractParams,
	MapOutput,
	MapParams,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
	SearchQuality,
} from "./types.ts";
import { asArray, asNumber, asRecord, asString, businessFailure, qualityDowngradeNote, sourceModeGapNote } from "./util.ts";

const MAX_RESULTS = 20;

/** Tavily 只有 basic 与 advanced 两档，deep 按 advanced 请求并在 notes 说明。 */
function depthOf(quality: SearchQuality): "basic" | "advanced" {
	return quality === "basic" ? "basic" : "advanced";
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const snippet = asString(item.content);
	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	if (snippet) hit.snippet = snippet;

	if (params.contents === "markdown") {
		const raw = asString(item.raw_content);
		if (raw) hit.content = raw;
	} else if (params.contents !== "none" && snippet) {
		hit.content = snippet;
	}

	const date = asString(item.published_date);
	if (date) hit.date = date;
	const score = asNumber(item.score);
	if (score !== undefined) hit.score = score;
	return hit;
}

function extractedBody(data: Record<string, unknown>, params: ExtractParams): string | undefined {
	const raw = asRecord(asArray(data.results)[0])?.raw_content;
	if (params.format === "text") return typeof raw === "string" && raw.length > 0 ? raw : undefined;
	return asString(raw);
}

/** Tavily：Bearer 鉴权，search 与 extract 都是 POST；结果字段见官方 API 参考。 */
export const tavilyAdapter: SearchAdapter = {
	preset: "tavily",
	capabilities: { search: true, fetch: true, map: true },

	unsupported(): string[] {
		return [];
	},

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		const body: Record<string, unknown> = {
			query: params.query,
			max_results: Math.min(params.limit, MAX_RESULTS),
			include_answer: params.answer === true,
			include_raw_content: params.contents === "markdown",
			search_depth: depthOf(params.quality),
			// 0 表示始终实时抓取；缓存年龄由插件固定，不开放给 agent。
			max_age_hours: 0,
		};
		if (params.domains?.length) body.include_domains = params.domains;
		// 官方 topic 默认 general，只有 news 需要显式发送。
		if (params.topic === "news") body.topic = "news";
		if (params.excludeDomains?.length) body.exclude_domains = params.excludeDomains;
		if (params.freshness) body.time_range = params.freshness;
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data || !Array.isArray(data.results)) {
			throw businessFailure(response, "tavily 响应缺少 results");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = asRecord(response.data) ?? {};
		const hits = asArray(data.results)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const answer = asString(data.answer);
		const notes = params.quality === "deep" ? [qualityDowngradeNote("tavily", "deep", "advanced")] : [];
		if (params.sourceMode) notes.push(sourceModeGapNote("tavily", params.sourceMode));
		// 官方 country 只接受国家全名枚举，alpha-2 无法直接映射，不发字段只说明降级。
		if (params.country) {
			notes.push(`tavily 的 country 只接受国家全名，country=${params.country} 已按供应商默认地区请求`);
		}
		return { hits, answer, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		const body: Record<string, unknown> = { urls: [params.url] };
		if (params.format === "text") body.format = "text";
		return { instance, path: "extract", method: "POST", body };
	},

	checkExtract(response: ProviderResponse, params: ExtractParams): void {
		const data = asRecord(response.data);
		if (!data) throw businessFailure(response, "tavily 响应格式无法解析");

		const failed = asArray(data.failed_results);
		if (failed.length > 0) {
			const first = asRecord(failed[0]);
			const url = asString(first?.url) ?? "目标地址";
			const reason = asString(first?.error) ?? "未知原因";
			throw businessFailure(response, `tavily 提取失败：${url}（${reason}）`, "network");
		}
		if (extractedBody(data, params) === undefined) throw businessFailure(response, "tavily 提取未返回正文", "network");
	},

	mapExtract(response: ProviderResponse, params: ExtractParams): ExtractOutput {
		const data = asRecord(response.data) ?? {};
		const format = params.format === "text" ? "text" : "markdown";
		return { format, content: extractedBody(data, params) ?? "" };
	},

	unsupportedExtract(params) {
		return params.format === "markdown" || params.format === "text" ? [] : [params.format];
	},

	buildMap(instance: ResolvedInstance, params: MapParams): RequestSpec {
		const body: Record<string, unknown> = { url: params.url, limit: params.limit };
		if (params.instructions) body.instructions = params.instructions;
		return { instance, path: "map", method: "POST", body, kind: "crawl" };
	},

	checkMap(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data || !Array.isArray(data.results)) {
			throw businessFailure(response, "tavily 响应缺少 results");
		}
	},

	mapSite(response: ProviderResponse): MapOutput {
		const data = asRecord(response.data) ?? {};
		const links = asArray(data.results)
			.map((item) => asString(item))
			.filter((url): url is string => url !== undefined)
			.map((url) => ({ url }));
		return { links };
	},
};
