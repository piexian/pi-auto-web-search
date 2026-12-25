import type { ErrorClass, ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse } from "../http.ts";
import type { PresetId } from "../presets.ts";
import type { ExtractParams, FetchOutputFormat, SearchParams, SearchQuality, SourceMode, Topic } from "./types.ts";

export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function asString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

/** 根据上游业务错误码或消息归类常见错误；无法识别时落回 server 以允许切换重试。 */
export function classifyBusinessError(text: string, fallback: ErrorClass = "server"): ErrorClass {
	if (/unauth|forbidden|invalid.?api.?key|invalid.?token|authentication|access.?denied/i.test(text)) return "auth";
	if (/quota|credit|insufficient|payment|balance|billing/i.test(text)) return "quota";
	if (/rate.?limit|too.?many|throttl|qps/i.test(text)) return "rateLimit";
	if (/time.?out|timed.?out/i.test(text)) return "timeout";
	return fallback;
}

/** 业务失败：保留状态码与上游 request_id，消息只写供应商结论；默认归为 server 以参与切换重试。 */
export function businessFailure(
	response: ProviderResponse,
	message: string,
	code: ErrorClass = "server",
): ProviderError {
	return new ProviderError({
		instance: response.instance,
		code,
		status: response.status,
		requestId: response.requestId,
		message,
	});
}

/** 仅用于不能同时接收包含和排除列表的搜索接口。 */
export function exclusiveDomainGaps(params: SearchParams): string[] {
	return params.domains?.length && params.excludeDomains?.length ? ["domains 与 excludeDomains 同时使用"] : [];
}

/** 请求构造与服务预筛使用同一份不支持参数清单。 */
export function rejectUnsupported(
	instance: ResolvedInstance,
	preset: PresetId,
	unsupported: string[],
): void {
	if (unsupported.length === 0) return;
	throw new ProviderError({
		instance: instance.id,
		code: "invalidRequest",
		message: `${preset} 不支持 ${unsupported.join("、")}`,
	});
}

/** 没有站点地图接口的供应商在 buildMap / mapSite 里抛出。 */
export function rejectNoMap(instanceId: string, preset: string): never {
	throw new ProviderError({
		instance: instanceId,
		code: "invalidRequest",
		message: `${preset} 没有站点地图接口`,
	});
}

/** 没有原生纯文本的多格式抓取接口用 Markdown 兑现 text。 */
export function markdownForText(format: FetchOutputFormat) {
	return format === "text" ? "markdown" : format;
}

/** 只返回 Markdown 的接口也能满足 text 请求，其他格式在预筛时跳过。 */
export function markdownOnlyExtract(params: ExtractParams): string[] {
	return params.format === "markdown" || params.format === "text" ? [] : [params.format];
}

/** 供应商接口没有质量字段时的降级说明；basic 已是默认深度，不必说明。 */
export function qualityGapNote(preset: PresetId, quality: SearchQuality): string | undefined {
	if (quality === "basic") return undefined;
	return `${preset} 没有质量参数，quality=${quality} 已按默认深度请求`;
}

/** 供应商有质量字段但兑现不了该档位时的降级说明。 */
export function qualityDowngradeNote(preset: PresetId, quality: SearchQuality, actual: string): string {
	return `${preset} 没有 ${quality} 档位，已按 ${actual} 请求`;
}

/** 供应商没有信源范围字段时的降级说明；不阻断请求，也不伪造上游字段。 */
export function sourceModeGapNote(preset: PresetId, sourceMode: SourceMode): string {
	return `${preset} 没有信源范围参数，sourceMode=${sourceMode} 已按供应商默认信源请求`;
}

/** 供应商没有主题字段时的降级说明；general 与不传等价，不必说明。 */
export function topicGapNote(preset: PresetId, topic: Topic | undefined): string | undefined {
	if (topic === undefined || topic === "general") return undefined;
	return `${preset} 没有主题参数，topic=${topic} 已按通用主题请求`;
}

/** 供应商没有地区偏好字段时的降级说明；不阻断请求，也不伪造上游字段。 */
export function countryGapNote(preset: PresetId, country: string | undefined): string | undefined {
	if (country === undefined) return undefined;
	return `${preset} 没有地区参数，country=${country} 已按供应商默认地区请求`;
}
