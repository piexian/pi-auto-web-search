import type { FetchOutputFormat } from "./adapters/types.ts";
import type { KeyQuotaConfig } from "./key-quota.ts";

/** 供应商预设：描述一家供应商的默认接口形态，实例只声明差异项。 */
export type PresetId = "tavily" | "exa" | "firecrawl" | "deepseek" | "kimi" | "xai" | "cloudflare" | "anysearch" | "tencent" | "baidu" | "zhipu";

export type AuthType = "bearer" | "header" | "query" | "body" | "none";

export type ChainKind = "search" | "fetch";

/** Cloudflare 搜索和各抓取格式实际使用的路径键。 */
export const CLOUDFLARE_TOOL_PATHS = {
	search: "search",
	markdown: "markdown",
	text: "markdown",
	html: "content",
	json: "json",
	links: "links",
} as const satisfies Record<"search" | FetchOutputFormat, string>;

export interface AuthSetting {
	type: AuthType;
	name?: string;
}

export interface PresetCapabilities {
	search: boolean;
	fetch: boolean;
	map: boolean;
}

export interface Preset {
	id: PresetId;
	baseUrl: string;
	auth: AuthSetting;
	paths: Record<string, string>;
	capabilities: PresetCapabilities;
	/** 供应商在默认链上的位置；缺一条表示该链默认不参与。 */
	defaultPriority: Partial<Record<ChainKind, number>>;
	/** 供应商允许零凭证（匿名额度）。 */
	anonymous: boolean;
	/** 供应商的默认端点是否使用账号 ID。 */
	requiresAccountId: boolean;
	/** 供应商默认的单密钥调用限额；后付费服务默认保护，实例可覆盖或显式设为 false 关闭。 */
	defaultKeyQuota?: KeyQuotaConfig;
}

const NO_ACCOUNT = { anonymous: false, requiresAccountId: false };

/** 内置供应商预设的默认地址、鉴权、端点与默认链位置。 */
export const PRESETS: Readonly<Record<PresetId, Preset>> = {
	tavily: {
		id: "tavily",
		baseUrl: "https://api.tavily.com",
		auth: { type: "bearer" },
		paths: {
			search: "/search",
			extract: "/extract",
			crawl: "/crawl",
			map: "/map",
			usage: "/usage",
		},
		capabilities: { search: true, fetch: true, map: true },
		defaultPriority: { search: 40, fetch: 40 },
		...NO_ACCOUNT,
	},
	exa: {
		id: "exa",
		baseUrl: "https://api.exa.ai",
		auth: { type: "header", name: "x-api-key" },
		paths: { search: "/search", contents: "/contents" },
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { search: 10, fetch: 10 },
		...NO_ACCOUNT,
	},
	firecrawl: {
		id: "firecrawl",
		baseUrl: "https://api.firecrawl.dev",
		auth: { type: "bearer" },
		paths: {
			search: "/v2/search",
			scrape: "/v2/scrape",
			crawl: "/v2/crawl",
			map: "/v2/map",
		},
		capabilities: { search: true, fetch: true, map: true },
		defaultPriority: { search: 20, fetch: 20 },
		...NO_ACCOUNT,
	},
	deepseek: {
		id: "deepseek",
		baseUrl: "https://api.deepseek.com",
		auth: { type: "bearer" },
		paths: { search: "/v1/tools/search", fetch: "/v1/tools/fetch" },
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { search: 50, fetch: 50 },
		...NO_ACCOUNT,
	},
	kimi: {
		id: "kimi",
		baseUrl: "https://api.moonshot.cn",
		auth: { type: "bearer" },
		paths: { search: "/v1/tools/search_pro", fetch: "/v1/tools/fetch" },
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { search: 55, fetch: 55 },
		...NO_ACCOUNT,
	},
	xai: {
		id: "xai",
		baseUrl: "https://api.x.ai",
		auth: { type: "bearer" },
		paths: { responses: "/v1/responses" },
		capabilities: { search: true, fetch: false, map: false },
		defaultPriority: { search: 60 },
		...NO_ACCOUNT,
	},
	// base 结尾的 /v4 会被 canonicalBase 去掉，端点路径显式带上 /v4。
	cloudflare: {
		id: "cloudflare",
		baseUrl: "https://api.cloudflare.com/client/v4",
		auth: { type: "bearer" },
		paths: {
			search: "/v4/accounts/{accountId}/ai/websearch/",
			markdown: "/v4/accounts/{accountId}/browser-rendering/markdown",
			json: "/v4/accounts/{accountId}/browser-rendering/json",
			content: "/v4/accounts/{accountId}/browser-rendering/content",
			links: "/v4/accounts/{accountId}/browser-rendering/links",
			crawl: "/v4/accounts/{accountId}/browser-rendering/crawl",
		},
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { fetch: 15 },
		anonymous: false,
		requiresAccountId: true,
	},
	anysearch: {
		id: "anysearch",
		baseUrl: "https://api.anysearch.com",
		auth: { type: "bearer" },
		paths: {
			search: "/v1/search",
			extract: "/v1/extract",
			subDomains: "/v1/sub-domains",
		},
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { search: 30, fetch: 30 },
		anonymous: true,
		requiresAccountId: false,
	},
	baidu: {
		id: "baidu",
		baseUrl: "https://qianfan.baidubce.com",
		auth: { type: "bearer" },
		paths: {
			search: "/v2/ai_search/web_search",
			fetch: "/v2/ai_search/web_fetch",
		},
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { search: 25, fetch: 25 },
		...NO_ACCOUNT,
	},
	// 腾讯云元宝搜索服务 API KEY 兼容模式，只提供 SearchPro 搜索接口；后付费免费额度默认单密钥每自然月 2000 次。
	tencent: {
		id: "tencent",
		baseUrl: "https://api.wsa.cloud.tencent.com",
		auth: { type: "bearer" },
		paths: { search: "/SearchPro" },
		capabilities: { search: true, fetch: false, map: false },
		defaultPriority: { search: 35 },
		defaultKeyQuota: { limit: 2000, period: "month" },
		...NO_ACCOUNT,
	},
	zhipu: {
		id: "zhipu",
		baseUrl: "https://open.bigmodel.cn",
		auth: { type: "bearer" },
		paths: { search: "/api/paas/v4/web_search", reader: "/api/paas/v4/reader" },
		capabilities: { search: true, fetch: true, map: false },
		defaultPriority: { search: 45, fetch: 45 },
		...NO_ACCOUNT,
	},
};

export function isPresetId(value: string): value is PresetId {
	return Object.hasOwn(PRESETS, value);
}
