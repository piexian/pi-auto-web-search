/** 结尾的版本段，如 /v1、/v2、/v1beta；预设路径本身带版本段，base 里重复会拼出双份。 */
const VERSION_SEGMENT_RE = /\/v\d+[a-z0-9]*$/i;

/** 解析 base 地址，只接受 http(s)、无内嵌凭据、无查询串与 fragment。 */
export function parseBaseUrl(value: string): URL | undefined {
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		if (url.username || url.password) return undefined;
		if (url.search || url.hash) return undefined;
		return url;
	} catch {
		return undefined;
	}
}

/** 判断主机名是否是允许携带凭证的本机 HTTP 地址。 */
export function isLoopbackHost(hostname: string): boolean {
	const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
	return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/** 校验带凭证的 base 地址；远程 HTTP 不允许发送鉴权信息。 */
export function assertAuthenticatedBaseUrl(value: string, label: string): string {
	const url = parseBaseUrl(value);
	if (!url) {
		throw new Error(`${label} 必须是无账号密码、无查询串的 http(s) 地址：${value}`);
	}
	if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
		throw new Error(`${label} 带凭证时必须使用 HTTPS，HTTP 仅允许 localhost、127.0.0.1 或 ::1`);
	}
	return canonicalBase(value);
}

/** host 加路径前缀，去掉结尾斜杠与版本段；无法解析时原样返回。 */
export function canonicalBase(value: string): string {
	const url = parseBaseUrl(value);
	if (!url) return value.trim();
	const path = url.pathname.replace(/\/+$/, "").replace(VERSION_SEGMENT_RE, "");
	return `${url.origin}${path}`;
}

/** 校验并规范化 base 地址；失败时抛出带字段名的错误。 */
export function assertBaseUrl(value: string, label: string): string {
	if (!parseBaseUrl(value)) {
		throw new Error(`${label} 必须是无账号密码、无查询串的 http(s) 地址：${value}`);
	}
	return canonicalBase(value);
}

/** 拼接 base 与预设路径，路径以预设为准。 */
export function joinUrl(base: string, path: string): string {
	const normalized = canonicalBase(base);
	const suffix = path.startsWith("/") ? path : `/${path}`;
	return `${normalized}${suffix}`;
}
