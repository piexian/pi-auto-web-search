import type { PresetId } from "../presets.ts";
import { anysearchAdapter } from "./anysearch.ts";
import { tavilyAdapter } from "./tavily.ts";
import type { SearchAdapter } from "./types.ts";

/** 已实现的适配器；其余预制板在 P4 补齐。 */
export const ADAPTERS: Partial<Record<PresetId, SearchAdapter>> = {
	tavily: tavilyAdapter,
	anysearch: anysearchAdapter,
};
