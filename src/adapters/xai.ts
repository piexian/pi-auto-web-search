import type { ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse, type RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	Freshness,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
	SearchQuality,
	SourceMode,
	Topic,
} from "./types.ts";
import { asArray, asRecord, asString, businessFailure, rejectNoMap, rejectUnsupported } from "./util.ts";

/** Responses API 必须带模型名；官方示例用 grok-4.7，实例可用 model 覆盖。 */
export const DEFAULT_XAI_MODEL = "grok-4.7";

/** web_search 工具单次最多接受 5 个域名。 */
const MAX_DOMAINS = 5;

/** 质量档位只决定思考强度；是否搜索 X 由实例的 xSearch 开关决定。 */
const QUALITY_EFFORT: Record<SearchQuality, string> = {
	basic: "low",
	advanced: "medium",
	deep: "high",
};

const NO_FETCH = "xai 没有独立抓取接口";

/** 没有正文返回，contents 只能取 none；官方没有发布时间字段，freshness 走提示词软约束。 */
function unsupportedParams(params: SearchParams): string[] {
	return params.contents !== undefined && params.contents !== "none" ? ["contents"] : [];
}

/** freshness 在官方参数里没有对应字段，只能写进提示词。 */
const FRESHNESS_WINDOW: Record<Freshness, string> = {
	day: "最近一天",
	week: "最近一周",
	month: "最近一个月",
	year: "最近一年",
};

/** 信源范围官方没有对应字段，只作为提示词里的软约束。 */
const SOURCE_MODE_HINTS: Record<SourceMode, string> = {
	public: "优先采用公开网页来源。",
	authoritative: "优先采用权威垂直信源，如政府、学术与财经机构发布的内容。",
	mixed: "同时兼顾公开网页与权威垂直信源。",
};

/** 主题官方没有对应字段，新闻主题只写进提示词。 */
const TOPIC_HINTS: Record<Topic, string> = {
	general: "",
	news: "优先采用近期新闻报道。",
};

/** 提示词固定要求优先当前来源，freshness、sourceMode 与 topic 只追加约束。 */
function inputOf(params: SearchParams): string {
	const window = params.freshness ? `只采纳${FRESHNESS_WINDOW[params.freshness]}内发布的内容。` : "";
	const source = params.sourceMode ? SOURCE_MODE_HINTS[params.sourceMode] : "";
	const topic = params.topic ? TOPIC_HINTS[params.topic] : "";
	// 地区偏好官方没有对应字段，只写进提示词。
	const country = params.country ? `结果优先考虑 ${params.country} 地区。` : "";
	return `${params.query}\n\n优先采用当前可访问的来源，并核对页面发布或更新日期。${source}${topic}${country}${window}`;
}

function invalid(instance: ResolvedInstance, message: string): ProviderError {
	return new ProviderError({ instance: instance.id, code: "invalidRequest", message });
}

/** 域名过滤放在 web_search 工具的 filters 里，两者官方互斥。 */
function toolOf(instance: ResolvedInstance, params: SearchParams): Record<string, unknown> {
	const tool: Record<string, unknown> = { type: "web_search" };
	const domains = params.domains?.slice(0, MAX_DOMAINS);
	const excluded = params.excludeDomains?.slice(0, MAX_DOMAINS);
	if (domains?.length && excluded?.length) {
		throw invalid(instance, "xai 不能同时指定 domains 与 excludeDomains");
	}
	if (domains?.length) tool.filters = { allowed_domains: domains };
	else if (excluded?.length) tool.filters = { excluded_domains: excluded };
	return tool;
}

/** x_search 由实例固定开关决定；域名过滤只作用于 web_search。 */
function toolsOf(instance: ResolvedInstance, params: SearchParams): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [toolOf(instance, params)];
	if (instance.xSearch) tools.push({ type: "x_search" });
	return tools;
}

/** 正文在 output 的 output_text 里，来源在 annotations 与 citations 里。 */
function collect(data: Record<string, unknown>, params: SearchParams): SearchOutput {
	const texts: string[] = [];
	const hits: SearchHit[] = [];
	const seen = new Set<string>();

	const addHit = (value: unknown): void => {
		const url = asString(value);
		if (!url || seen.has(url)) return;
		seen.add(url);
		// 引用标注的 title 是编号（如 "1"），不是页面标题，直接用 URL。
		hits.push({ title: url, url });
	};

	for (const value of asArray(data.output)) {
		const item = asRecord(value);
		if (item?.type !== "message") continue;
		for (const block of asArray(item.content)) {
			const part = asRecord(block);
			if (part?.type !== "output_text") continue;
			const text = asString(part.text);
			if (text) texts.push(text);
			for (const annotation of asArray(part.annotations)) {
				const citation = asRecord(annotation);
				if (citation?.type === "url_citation") addHit(citation.url);
			}
		}
	}
	for (const citation of asArray(data.citations)) {
		addHit(typeof citation === "string" ? citation : asRecord(citation)?.url);
	}

	const notes: string[] = [];
	if ((params.domains?.length ?? 0) > MAX_DOMAINS || (params.excludeDomains?.length ?? 0) > MAX_DOMAINS) {
		notes.push(`xai 每次最多过滤 ${MAX_DOMAINS} 个域名，超出的已忽略`);
	}
	return { hits, answer: texts.join("\n\n") || undefined, notes };
}

/** xAI：走 Responses API 的 web_search 工具，返回答案与引用来源。 */
export const xaiAdapter: SearchAdapter = {
	preset: "xai",
	capabilities: { search: true, fetch: false, map: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "xai", unsupportedParams(params));

		const body: Record<string, unknown> = {
			model: instance.model ?? DEFAULT_XAI_MODEL,
			input: [{ role: "user", content: inputOf(params) }],
			tools: toolsOf(instance, params),
			reasoning: { effort: QUALITY_EFFORT[params.quality] },
		};
		return { instance, path: "responses", method: "POST", body };
	},

	checkSearch(response: ProviderResponse): void {
		const data = asRecord(response.data);
		if (!data || !Array.isArray(data.output)) {
			throw businessFailure(response, "xai 响应缺少 output");
		}
	},

	mapSearch(response: ProviderResponse, params: SearchParams): SearchOutput {
		const data = asRecord(response.data) ?? {};
		return { ...collect(data, params), rateLimit: response.rateLimit };
	},

	buildExtract(instance: ResolvedInstance): RequestSpec {
		throw invalid(instance, NO_FETCH);
	},

	mapExtract(): ExtractOutput {
		throw new ProviderError({ instance: "xai", code: "invalidRequest", message: NO_FETCH });
	},

	buildMap(instance) {
		rejectNoMap(instance.id, "xai");
	},

	mapSite() {
		rejectNoMap("xai", "xai");
	},
};
