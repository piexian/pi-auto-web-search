import type { ErrorClass, ResolvedInstance } from "../config.ts";
import { ProviderError, type ProviderResponse } from "../http.ts";
import type { PresetId } from "../presets.ts";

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

/** 业务失败：保留状态码与上游 request_id，消息只写供应商结论。 */
export function businessFailure(
	response: ProviderResponse,
	message: string,
	code: ErrorClass = "invalidRequest",
): ProviderError {
	return new ProviderError({
		instance: response.instance,
		code,
		status: response.status,
		requestId: response.requestId,
		message,
	});
}

/** 显式指定实例时不经链过滤，在请求构造处拦住该供应商兑现不了的参数。 */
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
