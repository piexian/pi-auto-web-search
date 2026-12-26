import type { PresetId } from "../presets.ts";
import { anysearchAdapter } from "./anysearch.ts";
import { baiduAdapter } from "./baidu.ts";
import { cloudflareAdapter } from "./cloudflare.ts";
import { deepseekAdapter } from "./deepseek.ts";
import { kimiAdapter } from "./kimi.ts";
import { exaAdapter } from "./exa.ts";
import { firecrawlAdapter } from "./firecrawl.ts";
import { tavilyAdapter } from "./tavily.ts";
import { tencentAdapter } from "./tencent.ts";
import { zhipuAdapter } from "./zhipu.ts";
import type { SearchAdapter } from "./types.ts";
import { xaiAdapter } from "./xai.ts";

/** 内置供应商的适配器；xai 与 tencent 没有抓取接口，由 capabilities 标记。 */
export const ADAPTERS: Partial<Record<PresetId, SearchAdapter>> = {
	tavily: tavilyAdapter,
	exa: exaAdapter,
	firecrawl: firecrawlAdapter,
	deepseek: deepseekAdapter,
	kimi: kimiAdapter,
	xai: xaiAdapter,
	cloudflare: cloudflareAdapter,
	anysearch: anysearchAdapter,
	tencent: tencentAdapter,
	baidu: baiduAdapter,
	zhipu: zhipuAdapter,
};
