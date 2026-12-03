import type { ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse, type RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	ExtractParams,
	MapLink,
	MapOutput,
	MapParams,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
} from "./types.ts";
import { asArray, asRecord, asString, businessFailure, qualityGapNote, rejectUnsupported, sourceModeGapNote } from "./util.ts";

const MAX_RESULTS = 100;

/** 官方 tbs 的预置时间范围。 */
const FRESHNESS_TBS = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" } as const;

/** 搜索响应里没有 answer 字段。 */
function unsupportedParams(params: SearchParams): string[] {
	return params.answer ? ["answer"] : [];
}

/** 上游用 success 判成败，错误在 error 与 code 里。 */
function firecrawlBody(response: ProviderResponse): Record<string, unknown> {
	const body = asRecord(response.data);
	if (!body) throw businessFailure(response, "firecrawl 响应不是 JSON 对象");
	if (body.success === false) {
		const code = asString(body.code);
		const message = asString(body.error) ?? "未知错误";
		throw businessFailure(response, `firecrawl 返回失败${code ? `（${code}）` : ""}：${message}`);
	}
	return body;
}

/** 搜索与 scrape 把有效载荷放在 data 里；map 没有这层信封。 */
function envelope(response: ProviderResponse): Record<string, unknown> {
	return asRecord(firecrawlBody(response).data) ?? {};
}

function mapLinkOf(value: unknown): MapLink | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;
	const link: MapLink = { url };
	const title = asString(item.title);
	if (title) link.title = title;
	const description = asString(item.description);
	if (description) link.description = description;
	return link;
}

function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const item = asRecord(value);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	// web 源的摘要字段是 description，news 源是 snippet，时间只在 news 源出现。
	const summary = asString(item.snippet) ?? asString(item.description);
	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	if (summary) hit.snippet = summary;

	if (params.contents === "markdown") {
		const markdown = asString(item.markdown);
		if (markdown) hit.content = markdown;
	} else if (params.contents !== "none" && summary) {
		hit.content = summary;
	}
	const date = asString(item.date);
	if (date) hit.date = date;
	return hit;
}

/** 主题决定响应数组名：news 源把结果放在 data.news，其余放在 data.web。 */
function sourceKey(params: SearchParams): "web" | "news" {
	return params.topic === "news" ? "news" : "web";
}

/** 按 format 取 scrape 正文；缺字段时返回 undefined，由 checkExtract 判失败。 */
function extractContent(data: Record<string, unknown>, params: ExtractParams): string | undefined {
	if (params.format === "json") {
		if (data.json === undefined) return undefined;
		return JSON.stringify(data.json);
	}
	if (params.format === "links") {
		if (!Array.isArray(data.links)) return undefined;
		return JSON.stringify(data.links);
	}
	return asString(params.format === "html" ? data.html : data.markdown);
}

/** Firecrawl：Bearer 鉴权，/v2/search 搜网页，/v2/scrape 按 format 取正文。 */
export const firecrawlAdapter: SearchAdapter = {
	preset: "firecrawl",
	capabilities: { search: true, fetch: true, map: true },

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
			sources: [sourceKey(params)],
		};
		if (params.domains?.length) body.includeDomains = params.domains;
		if (params.excludeDomains?.length) body.excludeDomains = params.excludeDomains;
		if (params.freshness) body.tbs = FRESHNESS_TBS[params.freshness];
		// 官方 country 只做结果地域加权，不传时保持供应商默认。
		if (params.country) body.country = params.country;
		// maxAge: 0 表示正文始终实时抓取，不走官方默认的 2 天缓存。
		if (params.contents === "markdown") body.scrapeOptions = { formats: ["markdown"], maxAge: 0 };
		return { instance, path: "search", method: "POST", body };
	},

	checkSearch(response: ProviderResponse, params: SearchParams): void {
		const data = envelope(response);
		const key = sourceKey(params);
		if (!Array.isArray(data[key])) {
			throw businessFailure(response, `firecrawl 响应缺少 data.${key}`);
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = envelope(response);
		const hits = asArray(data[sourceKey(params)])
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);
		const notes: string[] = [];
		const gap = qualityGapNote("firecrawl", params.quality);
		if (gap) notes.push(gap);
		if (params.sourceMode) notes.push(sourceModeGapNote("firecrawl", params.sourceMode));
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance, params: ExtractParams): RequestSpec {
		// maxAge: 0 同样让单页抓取始终实时，不用缓存正文。
		const formats =
			params.format === "json"
				? [{ type: "json", schema: params.schema }]
				: [params.format === "text" ? "markdown" : params.format];
		return { instance, path: "scrape", method: "POST", body: { url: params.url, formats, maxAge: 0 } };
	},

	checkExtract(response: ProviderResponse, params: ExtractParams): void {
		const data = envelope(response);
		if (extractContent(data, params) === undefined) {
			throw businessFailure(response, `firecrawl 抓取未返回 ${params.format}`, "network");
		}
	},

	mapExtract(response: ProviderResponse, params: ExtractParams): ExtractOutput {
		const data = envelope(response);
		const metadata = asRecord(data.metadata) ?? {};
		return { title: asString(metadata.title), content: extractContent(data, params) ?? "" };
	},

	/** 已兑现 markdown、html、json 与 links，不按格式裁链。 */
	unsupportedExtract() {
		return [];
	},

	buildMap(instance: ResolvedInstance, params: MapParams): RequestSpec {
		return {
			instance,
			path: "map",
			method: "POST",
			body: { url: params.url, limit: params.limit },
			kind: "crawl",
		};
	},

	checkMap(response: ProviderResponse): void {
		const body = firecrawlBody(response);
		if (!Array.isArray(body.links)) {
			throw businessFailure(response, "firecrawl 响应缺少 links");
		}
	},

	mapSite(response: ProviderResponse, params: MapParams): MapOutput {
		const body = asRecord(response.data) ?? {};
		const links = asArray(body.links)
			.map((item) => mapLinkOf(item))
			.filter((link): link is MapLink => link !== undefined);
		const notes = params.instructions
			? ["firecrawl 没有 instructions，已按默认站点地图请求"]
			: [];
		return { links, notes };
	},
};
