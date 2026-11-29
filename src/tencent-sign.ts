import { createHash, createHmac } from "node:crypto";

/** 腾讯云 WSA 的服务名、动作与接口版本，签名与请求头共用同一份常量。 */
export const TENCENT_SERVICE = "wsa";
export const TENCENT_ACTION = "SearchPro";
export const TENCENT_VERSION = "2025-05-08";
export const TENCENT_CONTENT_TYPE = "application/json";

export interface TencentCredential {
	secretId: string;
	secretKey: string;
}

export interface TencentSignInput {
	method: string;
	url: string;
	/** 实际发送的 JSON 正文；没有正文时按空串参与哈希。 */
	body?: string;
	secretId: string;
	secretKey: string;
	/** epoch 秒，由调用方的 clock 提供，便于测试固定时间。 */
	timestamp: number;
	action?: string;
	version?: string;
	token?: string;
}

/** 解析一条 keys 项 SecretId:SecretKey；格式不对返回 undefined，不回显原文。 */
export function parseTencentCredential(value: string): TencentCredential | undefined {
	const index = value.indexOf(":");
	if (index <= 0 || index === value.length - 1) return undefined;
	const secretId = value.slice(0, index).trim();
	const secretKey = value.slice(index + 1).trim();
	if (!secretId || !secretKey) return undefined;
	if (secretKey.includes(":")) return undefined;
	return { secretId, secretKey };
}

function sha256Hex(data: string): string {
	return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: string | Buffer, data: string): Buffer {
	return createHmac("sha256", key).update(data, "utf8").digest();
}

/** UTC 日期段 YYYY-MM-DD，TC3 的 scope 用它。 */
function utcDate(timestamp: number): string {
	return new Date(timestamp * 1000).toISOString().slice(0, 10);
}

/**
 * 生成 TC3-HMAC-SHA256 的 Authorization。
 * canonical headers 固定为 content-type;host，host 取实际发出的请求头值（含端口），默认端口下与官方 SDK 结果一致。
 */
export function tencentAuthorization(input: TencentSignInput): string {
	const url = new URL(input.url);
	const date = utcDate(input.timestamp);
	const scope = `${date}/${TENCENT_SERVICE}/tc3_request`;
	const signedHeaders = "content-type;host";
	const canonicalRequest = [
		input.method.toUpperCase(),
		url.pathname,
		url.search.slice(1),
		`content-type:${TENCENT_CONTENT_TYPE}\nhost:${url.host}\n`,
		signedHeaders,
		sha256Hex(input.body ?? ""),
	].join("\n");
	const stringToSign = [
		"TC3-HMAC-SHA256",
		String(input.timestamp),
		scope,
		sha256Hex(canonicalRequest),
	].join("\n");

	const kDate = hmac(`TC3${input.secretKey}`, date);
	const kService = hmac(kDate, TENCENT_SERVICE);
	const kSigning = hmac(kService, "tc3_request");
	const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

	return `TC3-HMAC-SHA256 Credential=${input.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/** 一次 WSA 调用需要的请求头；token 只随请求头发送，不参与签名，也不出现在报错里。 */
export function tencentSignedHeaders(input: TencentSignInput): Record<string, string> {
	const url = new URL(input.url);
	const headers: Record<string, string> = {
		Host: url.host,
		"Content-Type": TENCENT_CONTENT_TYPE,
		"X-TC-Action": input.action ?? TENCENT_ACTION,
		"X-TC-Version": input.version ?? TENCENT_VERSION,
		"X-TC-Timestamp": String(input.timestamp),
	};
	if (input.token) headers["X-TC-Token"] = input.token;
	headers.Authorization = tencentAuthorization(input);
	return headers;
}
