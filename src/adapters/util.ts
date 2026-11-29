import type { ErrorClass } from "../config.ts";
import { ProviderError, type ProviderResponse } from "../http.ts";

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
