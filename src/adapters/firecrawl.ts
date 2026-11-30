import type { ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse, type RequestSpec } from "../http.ts";
import type { ExtractOutput, SearchAdapter, SearchHit, SearchOutput, SearchParams } from "./types.ts";
import { asArray, asRecord, asString, businessFailure, qualityGapNote, rejectUnsupported, sourceModeGapNote } from "./util.ts";

const MAX_RESULTS = 100;

/** 官方 tbs 的预置时间范围。 */
const FRESHNESS_TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" } as const;

/** 搜索响应里没有 answer 字段。 */
function unsupportedParams(params: SearchParams): string[] {
	return params.answer ? ["answer"] : [];
}

/** 上游用 success 判成败，错误在 error 与 code 里；返回 data 对象。 */
function envelope(response: ProviderResponse): Record<string, unknown> {
	const body = asRecord(response.data);
	if (!body) throw businessFailure(response, "firecrawl 响应不是 JSON 对象");
	if (body.success === false) {
		const code = asString(body.code);
		const message = asString(body.error) ?? "未知错误";
		throw businessFailure(response, `firecrawl 返回失败${code ? `（${code}）` : ""}：${message}`);
	}
	return asRecord(body.data) ?? {};
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const description = asString(item.description);
	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	if (description) hit.snippet = description;

	if (params.contents === "markdown") {
		const markdown = asString(item.markdown);
		if (markdown) hit.content = markdown;
	} else if (params.contents !== "none" && description) {
		hit.content = description;
	}
	return hit;
}

/** Firecrawl：Bearer 鉴权，/v2/search 搜网页，/v2/scrape 取 markdown 正文。 */
export const firecrawlAdapter: SearchAdapter = {
	preset: "firecrawl",
	capabilities: { search: true, fetch: true },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "firecrawl", unsupportedParams(params));
		if (params.domains?.length && params.excludeDomains?.length) {
			throw new ProviderError({
				instance: instance.id,
				code: "invalidRequest",
				message: "firecrawl 不能同时指定 domains 与 excludeDomains",
			});
		}

		const body: Record<string, unknown> = {
			query: params.query,
			limit: Math.min(params.limit, MAX_RESULTS),
			sources: ["web"],
		};
		if (params.domains?.length) body.includeDomains = params.domains;
		if (params.excludeDomains?.length) body.excludeDomains = params.excludeDomains;
		if (params.freshness) body.tbs = FRESHNESS_TBS[params.freshness];
		// maxAge: 0 表示正文始终实时抓取，不走官方默认的 2 天缓存。
		if (params.contents === "markdown") body.scrapeOptions = { formats: ["markdown"], maxAge: 0 };
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = envelope(response);
		if (!Array.isArray(data.web)) {
			throw businessFailure(response, "firecrawl 响应缺少 data.web");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = envelope(response);
		const hits = asArray(data.web)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const gap = qualityGapNote("firecrawl", params.quality);
		if (gap) notes.push(gap);
		if (params.sourceMode) notes.push(sourceModeGapNote("firecrawl", params.sourceMode));
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, url: string): RequestSpec {
		// maxAge: 0 同样让单页抓取始终实时，不用缓存正文。
		return { instance, path: "scrape", method: "POST", body: { url, formats: ["markdown"], maxAge: 0 } };
	},

	checkExtract(response: ProviderResponse): void {
		const data = envelope(response);
		if (!asString(data.markdown)) {
			throw businessFailure(response, "firecrawl 抓取未返回 markdown", "network");
		}
	},

	mapExtract(response: ProviderResponse): ExtractOutput {
		const data = envelope(response);
		const metadata = asRecord(data.metadata) ?? {};
		return { title: asString(metadata.title), content: asString(data.markdown) ?? "" };
	},
};
