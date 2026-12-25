import type { ErrorClass, ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse, type RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
	SourceMode,
} from "./types.ts";
import { asArray, asNumber, asRecord, asString, businessFailure, countryGapNote, exclusiveDomainGaps, qualityGapNote, rejectNoMap, rejectUnsupported } from "./util.ts";

/** SearchPro 只按 10/20 条档位返回，超出 10 条的一律请求 20 条。 */
const CNT_TIERS = [10, 20] as const;

const MAX_EXCLUDE_DOMAINS = 5;

/** 信源范围映射官方 Mode：0 公开网页，1 优质权威垂直结果，2 混合结果。 */
const SOURCE_MODE_VALUES: Record<SourceMode, number> = { public: 0, authoritative: 1, mixed: 2 };

/** 不传 sourceMode 时保持官方的公开网页结果。 */
const DEFAULT_MODE = SOURCE_MODE_VALUES.public;

const FRESHNESS_CODES = { day: "d1", week: "d7", month: "m1", year: "y1" } as const;

const NO_FETCH = "tencent 只有 SearchPro 搜索接口";

/** 搜索词之外的入参都有硬限制，越界的参数直接让实例被跳过。 */
function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	const domains = params.domains ?? [];
	const excluded = params.excludeDomains ?? [];
	if (domains.length > 1) names.push("多个 domains");
	names.push(...exclusiveDomainGaps(params));
	if (excluded.length > MAX_EXCLUDE_DOMAINS) names.push(`超过 ${MAX_EXCLUDE_DOMAINS} 个 excludeDomains`);
	if (params.answer) names.push("answer");
	if (params.contents === "markdown") names.push("contents=markdown");
	return names;
}

function cntOf(limit: number): number {
	return limit > CNT_TIERS[0] ? CNT_TIERS[1] : CNT_TIERS[0];
}

function siteOf(params: SearchParams): string | undefined {
	if (params.domains?.length) return params.domains[0];
	if (params.excludeDomains?.length) return `exclude:${params.excludeDomains.join("|")}`;
	return undefined;
}

/** 腾讯云业务错误码到重试分类的映射。 */
function errorClassOf(code: string): ErrorClass {
	if (code === "RequestLimitExceeded" || code.startsWith("RequestLimitExceeded.") || code.startsWith("LimitExceeded")) {
		return "rateLimit";
	}
	if (
		code === "UnauthorizedOperation"
		|| code.startsWith("UnauthorizedOperation.")
		|| code === "ResourceNotFound"
		|| code.startsWith("AuthFailure")
	) {
		return "auth";
	}
	if (
		code === "ResourceUnavailable"
		|| code.startsWith("ResourceUnavailable.")
		|| code === "ResourceInsufficient"
		|| code.startsWith("ResourceInsufficient.")
	) {
		return "quota";
	}
	if (code.startsWith("InvalidParameter")) return "invalidRequest";
	return "server";
}

/** 响应信封：Response.Error 与只有 Msg 的异常状态都在这里抛 ProviderError。 */
function envelope(response: ProviderResponse): Record<string, unknown> {
	const body = asRecord(response.data);
	const data = body ? asRecord(body.Response) : undefined;
	if (!data) throw businessFailure(response, "tencent 响应缺少 Response");

	const error = asRecord(data.Error);
	if (error) {
		const code = asString(error.Code) ?? "未知错误码";
		const message = asString(error.Message) ?? "未知错误";
		throw businessFailure(response, `tencent 返回 ${code}：${message}`, errorClassOf(code));
	}

	if (!Array.isArray(data.Pages)) {
		const message = asString(data.Msg);
		throw businessFailure(response, message ? `tencent 返回：${message}` : "tencent 响应缺少 Pages");
	}
	return data;
}

/** Pages 的每一项是一段 JSON 字符串；解析不了的条目跳过，不算整体失败。 */
function hitOf(value: unknown, params: SearchParams): SearchHit | undefined {
	const text = asString(value);
	if (!text) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}

	const item = asRecord(parsed);
	if (!item) return undefined;
	const url = asString(item.url);
	if (!url) return undefined;

	const hit: SearchHit = { title: asString(item.title) ?? url, url };
	const passage = asString(item.passage);
	if (passage) hit.snippet = passage;
	const content = params.contents === "none" ? undefined : asString(item.content);
	if (content) hit.content = content;
	const date = asString(item.date);
	if (date) hit.date = date;
	const score = asNumber(item.score);
	if (score !== undefined) hit.score = score;
	return hit;
}

/** 腾讯云元宝搜索：使用服务 API KEY（Bearer）调用 SearchPro，只提供搜索。 */
export const tencentAdapter: SearchAdapter = {
	preset: "tencent",
	capabilities: { search: true, fetch: false, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "tencent", unsupportedParams(params));

		const body: Record<string, unknown> = {
			Query: params.query,
			Cnt: cntOf(params.limit),
			Mode: params.sourceMode === undefined ? DEFAULT_MODE : SOURCE_MODE_VALUES[params.sourceMode],
		};
		// 官方 Industry 支持 gov/news/acad/finance，这里只映射 news。
		if (params.topic === "news") body.Industry = "news";
		const site = siteOf(params);
		if (site) body.Site = site;
		if (params.freshness) body.Freshness = FRESHNESS_CODES[params.freshness];
		if (params.contents === "summary") body.Switch = "open_summary";
		return {
			instance,
			path: "search",
			method: "POST",
			body,
		};
	},

	checkSearch(response: ProviderResponse): void {
		envelope(response);
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = envelope(response);
		const hits = asArray(data.Pages)
			.map((item) => hitOf(item, params))
			.filter((hit): hit is SearchHit => hit !== undefined);

		const cnt = cntOf(params.limit);
		const notes: string[] = [];
		if (params.limit < cnt) notes.push(`tencent 每次按 ${cnt} 条档位返回，已按 ${params.limit} 条裁剪`);
		const gap = qualityGapNote("tencent", params.quality);
		if (gap) notes.push(gap);
		const countryGap = countryGapNote("tencent", params.country);
		if (countryGap) notes.push(countryGap);
		return { hits, notes, rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance): RequestSpec {
		throw new ProviderError({ instance: instance.id, code: "invalidRequest", message: NO_FETCH });
	},

	mapExtract(): ExtractOutput {
		throw new ProviderError({ instance: "tencent", code: "invalidRequest", message: NO_FETCH });
	},

	buildMap(instance) {
		rejectNoMap(instance.id, "tencent");
	},

	mapSite() {
		rejectNoMap("tencent", "tencent");
	},
};
