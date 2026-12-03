/** 供应商预设：描述一家供应商的默认接口形态，实例只声明差异项。 */
export type PresetId = "tavily" | "exa" | "firecrawl" | "deepseek" | "xai" | "cloudflare" | "anysearch" | "tencent";

export type AuthType = "bearer" | "header" | "query" | "body" | "tencent" | "none";

export type ChainKind = "search" | "fetch";

export interface AuthSetting {
	type: AuthType;
	name?: string;
}

export interface Preset {
	id: PresetId;
	baseUrl: string;
	auth: AuthSetting;
	paths: Record<string, string>;
	/** 供应商在默认链上的位置；缺一条表示该链默认不参与。 */
	defaultPriority: Partial<Record<ChainKind, number>>;
	/** 供应商允许零凭证（匿名额度）。 */
	anonymous: boolean;
	/** 供应商要求账号 id，缺失时先标记待回填。 */
	requiresAccountId: boolean;
}

const NO_ACCOUNT = { anonymous: false, requiresAccountId: false };

/** 八家内置供应商预设的默认地址、鉴权、端点与默认链位置。 */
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
		defaultPriority: { search: 40, fetch: 40 },
		...NO_ACCOUNT,
	},
	exa: {
		id: "exa",
		baseUrl: "https://api.exa.ai",
		auth: { type: "header", name: "x-api-key" },
		paths: { search: "/search", contents: "/contents" },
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
		defaultPriority: { search: 20, fetch: 20 },
		...NO_ACCOUNT,
	},
	deepseek: {
		id: "deepseek",
		baseUrl: "https://api.deepseek.com",
		auth: { type: "bearer" },
		paths: { search: "/v1/tools/search", fetch: "/v1/tools/fetch" },
		defaultPriority: { search: 50, fetch: 50 },
		...NO_ACCOUNT,
	},
	xai: {
		id: "xai",
		baseUrl: "https://api.x.ai",
		auth: { type: "bearer" },
		paths: { responses: "/v1/responses" },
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
			crawl: "/v4/accounts/{accountId}/browser-rendering/crawl",
		},
		defaultPriority: { fetch: 15 },
		anonymous: false,
		requiresAccountId: true,
	},
	anysearch: {
		id: "anysearch",
		baseUrl: "https://api.anysearch.com",
		auth: { type: "none" },
		paths: {
			search: "/v1/search",
			extract: "/v1/extract",
			subDomains: "/v1/sub-domains",
		},
		defaultPriority: { search: 30, fetch: 30 },
		anonymous: true,
		requiresAccountId: false,
	},
	// 腾讯云元宝搜索只提供 SearchPro 搜索接口，凭证是 SecretId:SecretKey。
	tencent: {
		id: "tencent",
		baseUrl: "https://wsa.tencentcloudapi.com",
		auth: { type: "tencent" },
		paths: { search: "/" },
		defaultPriority: { search: 35 },
		...NO_ACCOUNT,
	},
};

export function isPresetId(value: string): value is PresetId {
	return Object.hasOwn(PRESETS, value);
}
