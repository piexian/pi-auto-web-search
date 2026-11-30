import type { ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse, type RequestSpec } from "../http.ts";
import type {
	ExtractOutput,
	SearchAdapter,
	SearchHit,
	SearchOutput,
	SearchParams,
	SearchQuality,
} from "./types.ts";
import { asArray, asRecord, asString, businessFailure, rejectUnsupported } from "./util.ts";

/** Responses API 必须带模型名；官方示例用 grok-4.7，实例可用 model 覆盖。 */
const DEFAULT_MODEL = "grok-4.7";

/** web_search 工具单次最多接受 5 个域名。 */
const MAX_DOMAINS = 5;

/** 质量档位决定思考强度，deep 同时搜索 X。 */
const QUALITY_ROUTING: Record<SearchQuality, { effort: string; xSearch: boolean }> = {
	basic: { effort: "low", xSearch: false },
	advanced: { effort: "medium", xSearch: false },
	deep: { effort: "high", xSearch: true },
};

const NO_FETCH = "xai 没有独立抓取接口";

/** 没有正文返回，contents 只能取 none；freshness 没有对应参数。 */
function unsupportedParams(params: SearchParams): string[] {
	const names: string[] = [];
	if (params.contents !== undefined && params.contents !== "none") names.push("contents");
	if (params.freshness) names.push("freshness");
	return names;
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

/** deep 档位在 web_search 之外再加 x_search；域名过滤只作用于 web_search。 */
function toolsOf(instance: ResolvedInstance, params: SearchParams): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [toolOf(instance, params)];
	if (QUALITY_ROUTING[params.quality].xSearch) tools.push({ type: "x_search" });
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
	capabilities: { search: true, fetch: false },

	unsupported: unsupportedParams,

	buildSearch(instance: ResolvedInstance, params: SearchParams): RequestSpec {
		rejectUnsupported(instance, "xai", unsupportedParams(params));

		const body: Record<string, unknown> = {
			model: instance.model ?? DEFAULT_MODEL,
			input: [{ role: "user", content: params.query }],
			tools: toolsOf(instance, params),
			reasoning: { effort: QUALITY_ROUTING[params.quality].effort },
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
};
