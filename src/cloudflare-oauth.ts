import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ConfigStore, type BackfillCloudflareOptions, type CloudflareOAuthConfig } from "./config.ts";
import { oauthLockTarget, withOAuthLock } from "./oauth-lock.ts";

/** 默认多实例 OAuth 令牌目录。 */
export const DEFAULT_TOKEN_DIR = join(homedir(), ".pi", "agent", "search-oauth");

/** 旧版全局单令牌文件路径，检测到后按目标实例自动转换。 */
export const DEFAULT_LEGACY_TOKEN_PATH = join(homedir(), ".pi", "agent", "search-oauth.json");

/** 旧授权的退出目标，与合法实例 ID 不重名。 */
export const LEGACY_OAUTH_TARGET = "@legacy";

/** 默认配置文件路径，登录后回填 accountId。 */
export const DEFAULT_CONFIG_PATH = join(homedir(), ".pi", "agent", "search.json");

/** 剩余寿命低于该秒数即刷新。 */
export const REFRESH_MARGIN_SECONDS = 60;

/** 授权链接与 code_verifier 的保留时长。 */
export const STATE_TTL_MS = 10 * 60 * 1000;

/** 账号列表端点，不在 cloudflareOAuth 配置里。 */
const DEFAULT_ACCOUNTS_URL = "https://api.cloudflare.com/client/v4/accounts";

/** 撤销端点，与授权端点同域。 */
const DEFAULT_REVOKE_URL = "https://dash.cloudflare.com/oauth2/revoke";

const DEFAULT_TIMEOUT_MS = 30_000;

const REQUEST_ID_HEADERS = ["cf-ray", "x-request-id"];

/** 令牌文件内容，字段名与文件一致。 */
export interface OAuthToken {
	access_token: string;
	refresh_token: string;
	/** 过期时间，epoch 秒。 */
	expires_at: number;
	scopes: string[];
	account_id: string;
}

/** OAuth 协议或流程错误；code 对齐上游 error 字段，消息里不带令牌。 */
export class OAuthError extends Error {
	readonly code: string;
	readonly status?: number;
	readonly requestId?: string;

	constructor(code: string, message: string, init: { status?: number; requestId?: string } = {}) {
		super(message);
		this.name = "OAuthError";
		this.code = code;
		this.status = init.status;
		this.requestId = init.requestId;
	}
}

/** 一次登录的结果：令牌已落盘，accountId 回填情况一并带出。 */
export interface LoginResult {
	token: OAuthToken;
	/** 被写入 accountId 的实例 id。 */
	updatedInstances: string[];
	/** 账号查询或配置回填失败的原因，令牌仍然有效。 */
	warning?: string;
}

/** 一次登出的结果：远端撤销失败时本地令牌照样清除。 */
export interface LogoutResult {
	token?: OAuthToken;
	/** 远端撤销失败的原因。 */
	warning?: string;
}

export interface CloudflareOAuthOptions {
	/** 该令牌绑定的 Cloudflare 实例 ID。 */
	instanceId: string;
	/** 配置里的 cloudflareOAuth 段，授权链接与换发都用它。 */
	config: CloudflareOAuthConfig;
	/** 多实例令牌保存目录，默认 ~/.pi/agent/search-oauth。 */
	tokenDir?: string;
	configPath?: string;
	/** 配置文件与令牌目录分离时仍使用配置目录下的稳定共享锁。 */
	lockTarget?: string;
	fetch?: typeof globalThis.fetch;
	/** 返回 epoch 毫秒。 */
	clock?: () => number;
	accountsUrl?: string;
	revokeUrl?: string;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
}

interface PendingLogin {
	verifier: string;
	createdAt: number;
}

/** 32 字节随机数，base64url 无填充，共 43 个字符。 */
export function createCodeVerifier(): string {
	return randomBytes(32).toString("base64url");
}

/** PKCE S256 挑战值。 */
export function codeChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

/** 解析粘贴的授权码或完整回调链接；带 state 时校验与本次授权一致。 */
export function parseAuthorizationCode(
	raw: string,
	expectedState?: string,
): { code: string; state?: string } {
	const text = raw.trim();
	if (!text) throw new OAuthError("invalid_code", "授权码不能为空");

	let params: URLSearchParams | undefined;
	if (/^https?:\/\//i.test(text)) {
		try {
			params = new URL(text).searchParams;
		} catch {
			throw new OAuthError("invalid_code", "回调链接格式无效，请粘贴授权码或完整回调 URL");
		}
	} else if (text.startsWith("?") || /(?:^|&)code=/.test(text)) {
		params = new URLSearchParams(text.replace(/^\?/, ""));
	}

	if (!params) return { code: text };

	const error = params.get("error")?.trim();
	if (error) {
		const desc = params.get("error_description")?.trim();
		throw new OAuthError(error, desc ? `Cloudflare 拒绝授权（${error}）：${desc}` : `Cloudflare 拒绝授权（${error}）`);
	}
	const code = params.get("code")?.trim();
	if (!code) throw new OAuthError("invalid_code", "回调链接缺少 code 参数，请粘贴完整链接或授权码");

	const state = params.get("state")?.trim() || undefined;
	if (expectedState && state && state !== expectedState) {
		throw new OAuthError("invalid_state", "回调链接的 state 与本次授权不匹配，请重新发起登录");
	}
	return { code, state };
}

const INSTANCE_ID_RE = /^[A-Za-z0-9_-]+$/;

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function unlinkIfExists(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
}

function assertInstanceId(instanceId: string): string {
	if (!INSTANCE_ID_RE.test(instanceId)) {
		throw new Error(`Cloudflare OAuth 实例 ID 格式无效：${instanceId}`);
	}
	return instanceId;
}

/** 构造实例令牌文件名：<instanceId>+<accountId>.json，缺失 accountId 时为 <instanceId>.json。 */
export function instanceTokenFileName(instanceId: string, accountId?: string): string {
	assertInstanceId(instanceId);
	const safeAccount = (accountId ?? "").trim().replace(/[^A-Za-z0-9_-]+/g, "");
	return safeAccount ? `${instanceId}+${safeAccount}.json` : `${instanceId}.json`;
}

/** 从令牌文件名提取实例 ID；非约定格式的 .json 或临时文件返回 undefined。 */
export function instanceIdFromTokenFile(fileName: string): string | undefined {
	if (!fileName.endsWith(".json")) return undefined;
	const stem = fileName.slice(0, -".json".length);
	const plusIndex = stem.indexOf("+");
	if (plusIndex === -1) return INSTANCE_ID_RE.test(stem) ? stem : undefined;
	if (stem.indexOf("+", plusIndex + 1) !== -1) return undefined;
	const instanceId = stem.slice(0, plusIndex);
	const accountPart = stem.slice(plusIndex + 1);
	return INSTANCE_ID_RE.test(instanceId) && INSTANCE_ID_RE.test(accountPart) ? instanceId : undefined;
}

/** 判断目录里的文件名是否归属指定实例。 */
export function isInstanceTokenFile(fileName: string, instanceId: string): boolean {
	return instanceIdFromTokenFile(fileName) === instanceId;
}

/** 列出指定实例在令牌目录下的全部候选文件，按修改时间倒序排列。 */
export function findInstanceTokenFiles(tokenDir: string, instanceId: string): string[] {
	if (!INSTANCE_ID_RE.test(instanceId)) return [];
	let entries: string[];
	try {
		entries = readdirSync(tokenDir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}

	const matched: { name: string; path: string; mtimeMs: number }[] = [];
	for (const name of entries) {
		if (!isInstanceTokenFile(name, instanceId)) continue;
		const fullPath = join(tokenDir, name);
		try {
			matched.push({ name, path: fullPath, mtimeMs: statSync(fullPath).mtimeMs });
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}

	matched.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
	return matched.map((item) => item.path);
}

/** 读取指定实例的有效 OAuth 令牌及路径；文件损坏时原样保留并返回 undefined。 */
export function readInstanceOAuthToken(
	tokenDir: string,
	instanceId: string,
): { path: string; token: OAuthToken } | undefined {
	for (const path of findInstanceTokenFiles(tokenDir, instanceId)) {
		const token = readTokenFile(path);
		if (token) return { path, token };
	}
	return undefined;
}

/** 读取令牌目录下全部有效实例令牌，按实例 ID 映射。 */
export function readAllInstanceOAuthTokens(
	tokenDir: string,
	onError?: (instanceId: string | undefined, error: unknown) => void,
): Record<string, OAuthToken> {
	const tokens: Record<string, OAuthToken> = Object.create(null);
	let entries: string[];
	try {
		entries = readdirSync(tokenDir);
	} catch (error) {
		if (!isEnoent(error)) {
			if (!onError) throw error;
			onError(undefined, error);
		}
		return tokens;
	}

	const ids = new Set<string>();
	for (const name of entries) {
		const id = instanceIdFromTokenFile(name);
		if (id) ids.add(id);
	}

	for (const id of [...ids].sort()) {
		try {
			const found = readInstanceOAuthToken(tokenDir, id);
			if (found) tokens[id] = found.token;
			else onError?.(id, new Error("未读到有效的 OAuth 令牌文件"));
		} catch (error) {
			if (!onError) throw error;
			onError(id, error);
		}
	}
	return tokens;
}

type BeforeTokenPublish = () => (() => void) | undefined;

/** 在持锁期间安装令牌，不能接管仅大小写不同的其他实例的文件名。 */
function installToken(tokenDir: string, instanceId: string, token: OAuthToken, beforePublish?: BeforeTokenPublish): string {
	assertInstanceId(instanceId);
	for (const name of readdirSync(tokenDir)) {
		const id = instanceIdFromTokenFile(name);
		if (id && id !== instanceId && id.toLowerCase() === instanceId.toLowerCase()) {
			throw new Error(`OAuth 实例名与已存凭据仅大小写不同：${instanceId}、${id}`);
		}
	}
	const existing = findInstanceTokenFiles(tokenDir, instanceId);
	const requested = join(tokenDir, instanceTokenFileName(instanceId, token.account_id));
	const target = existing.find(path => path.toLowerCase() === requested.toLowerCase()) ?? requested;
	writeTokenFile(target, token, beforePublish);
	for (const path of existing) {
		if (path !== target) unlinkIfExists(path);
	}
	return target;
}

/** 将实例令牌原子写入并清理该实例的旧文件名。 */
export function saveInstanceOAuthToken(tokenDir: string, instanceId: string, token: OAuthToken, lockTarget: string = tokenDir): string {
	return withOAuthLock(tokenDir, () => installToken(tokenDir, instanceId, token), lockTarget);
}

function removeTokenFiles(tokenDir: string, instanceId: string): void {
	for (const path of findInstanceTokenFiles(tokenDir, instanceId)) unlinkIfExists(path);
}

/** 在同一次写锁内清理实例文件并取出需要撤销的授权。 */
function takeInstanceToken(tokenDir: string, instanceId: string, lockTarget: string = tokenDir): OAuthToken | undefined {
	if (!existsSync(tokenDir)) return undefined;
	return withOAuthLock(tokenDir, () => {
		const token = readInstanceOAuthToken(tokenDir, instanceId)?.token;
		removeTokenFiles(tokenDir, instanceId);
		return token;
	}, lockTarget);
}

export function clearInstanceOAuthTokens(tokenDir: string, instanceId: string, lockTarget: string = tokenDir): void {
	takeInstanceToken(tokenDir, instanceId, lockTarget);
}

function ownerOfGrant(tokenDir: string, token: OAuthToken): string | undefined {
	return Object.entries(readAllInstanceOAuthTokens(tokenDir)).find(([, other]) =>
		other.access_token === token.access_token || (!!token.refresh_token && other.refresh_token === token.refresh_token),
	)?.[0];
}

/** 只有唯一或明确选定的实例能认领旧授权，读回成功后才删除源文件。 */
export function migrateLegacyOAuthToken(options: {
	legacyTokenPath: string;
	tokenDir: string;
	instanceIds: readonly string[];
	targetId?: string;
	lockTarget?: string;
}): string[] {
	const { legacyTokenPath, tokenDir, targetId, lockTarget = tokenDir } = options;
	const ids = [...new Set(options.instanceIds)];
	if (targetId !== undefined && !ids.includes(targetId)) throw new Error(`不是已启用的 OAuth 实例：${targetId}`);
	const id = targetId ?? (ids.length === 1 ? ids[0] : undefined);
	if (!id || !statSync(legacyTokenPath, { throwIfNoEntry: false })) return [];
	assertInstanceId(id);
	return withOAuthLock(tokenDir, () => {
		const legacy = readTokenFile(legacyTokenPath);
		if (!legacy) return [];
		const files = findInstanceTokenFiles(tokenDir, id);
		const owner = ownerOfGrant(tokenDir, legacy);
		if (owner && owner !== id) throw new Error(`旧授权已经由实例 ${owner} 使用，未迁移`);
		if (files.length > 0) {
			if (files.length !== 1 || !isDeepStrictEqual(readTokenFile(files[0]!), legacy)) {
				throw new Error(`实例 ${id} 已有凭据文件，未覆盖，旧文件已保留`);
			}
			unlinkSync(legacyTokenPath);
			return [id];
		}
		const target = installToken(tokenDir, id, legacy);
		try {
			if (!isDeepStrictEqual(readTokenFile(target), legacy)) throw new Error("迁移后未能读回相同的 OAuth 凭据");
			unlinkSync(legacyTokenPath);
		} catch (error) {
			unlinkIfExists(target);
			throw error;
		}
		return [id];
	}, lockTarget);
}

/** 退出仍在旧文件中的授权，无需创建或启用实例。 */
export async function logoutLegacyOAuth(options: {
	legacyTokenPath: string; tokenDir: string; lockTarget?: string; config: CloudflareOAuthConfig; fetch?: typeof globalThis.fetch; revokeUrl?: string;
}): Promise<LogoutResult> {
	if (!statSync(options.legacyTokenPath, { throwIfNoEntry: false })) return {};
	const token = withOAuthLock(options.tokenDir, () => {
		const stored = readTokenFile(options.legacyTokenPath);
		if (!stored) throw new Error("无法读取旧版 OAuth 凭据，原文件已保留");
		const owner = ownerOfGrant(options.tokenDir, stored);
		if (owner) throw new Error(`旧授权仍由实例 ${owner} 使用，请先完成迁移`);
		unlinkSync(options.legacyTokenPath);
		return stored;
	}, options.lockTarget ?? options.tokenDir);
	return new OAuthHttp(options.fetch).revoke(token, options.config.clientId, options.revokeUrl ?? DEFAULT_REVOKE_URL);
}

/** 读取指定路径的 OAuth 令牌文件；缺失或损坏时返回 undefined。 */
export function readOAuthToken(path: string): OAuthToken | undefined {
	return readTokenFile(path);
}

/** 授权链接；公共客户端只带 client_id 与 PKCE。 */
export function buildAuthorizeUrl(config: CloudflareOAuthConfig, state: string, challenge: string): string {
	const url = new URL(config.authorizeUrl);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", config.clientId);
	url.searchParams.set("redirect_uri", config.redirectUri);
	url.searchParams.set("scope", config.scopes);
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	return url.toString();
}

/** 登录后给目标实例写入 accountId。 */
export function backfillAccountId(
	configPath: string,
	accountId: string,
	env: NodeJS.ProcessEnv = process.env,
	options: BackfillCloudflareOptions = {},
): string[] {
	if (!accountId.trim() || !configPath) return [];
	return new ConfigStore(configPath).backfillCloudflareAccountId(accountId, env, options).updatedInstances;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** scope 可能是空格分隔的字符串或数组。 */
function scopesOf(value: unknown): string[] {
	if (typeof value === "string") return value.split(/\s+/).filter((item) => item !== "");
	if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
	return [];
}

/** 解析 token 端点响应；缺少 refresh_token 或 scope 时沿用旧值。 */
function parseGrant(
	body: Record<string, unknown>,
	previous: { refreshToken: string; scopes: string[] },
	nowMs: number,
): OAuthToken {
	const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
	const tokenType = typeof body.token_type === "string" ? body.token_type.trim().toLowerCase() : "";
	const expiresIn = Number(body.expires_in);
	const missing: string[] = [];
	if (!accessToken) missing.push("access_token");
	if (tokenType !== "bearer") missing.push("token_type");
	if (!Number.isFinite(expiresIn) || expiresIn <= 0) missing.push("expires_in");
	if (missing.length > 0) {
		throw new OAuthError("invalid_token_response", `OAuth 响应缺少必要字段：${missing.join("、")}`);
	}

	const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
	const scopes = scopesOf(body.scope);
	return {
		access_token: accessToken,
		refresh_token: refreshToken || previous.refreshToken,
		expires_at: Math.floor(nowMs / 1000) + expiresIn,
		scopes: scopes.length > 0 ? scopes : previous.scopes,
		account_id: "",
	};
}

/** 读取令牌文件；文件缺失或内容不合法都按未登录处理。 */
function readTokenFile(path: string): OAuthToken | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const accessToken = parsed.access_token;
	const expiresAt = parsed.expires_at;
	if (typeof accessToken !== "string" || !accessToken) return undefined;
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return undefined;
	return {
		access_token: accessToken,
		refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : "",
		expires_at: expiresAt,
		scopes: scopesOf(parsed.scopes),
		account_id: typeof parsed.account_id === "string" ? parsed.account_id : "",
	};
}

/** 原子写入令牌文件；目录权限 0700，临时文件以 0600 创建，rename 后权限随之保留。 */
function writeTokenFile(path: string, token: OAuthToken, beforePublish?: BeforeTokenPublish): void {
	const temp = `${path}.${randomUUID()}.tmp`;
	const payload = `${JSON.stringify(token, null, 2)}\n`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, payload, "utf8");
		} finally {
			closeSync(fd);
		}
		const rollback = beforePublish?.();
		try {
			renameSync(temp, path);
		} catch (error) {
			rollback?.();
			throw error;
		}
	} finally {
		if (existsSync(temp)) unlinkSync(temp);
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 上游错误描述：OAuth 端点用 error_description，Cloudflare v4 用 errors[0].message。 */
function descriptionOf(body: Record<string, unknown>): string {
	if (typeof body.error_description === "string" && body.error_description.trim()) {
		return body.error_description.trim();
	}
	const errors = body.errors;
	if (Array.isArray(errors)) {
		const first = errors.find((item) => isRecord(item) && typeof item.message === "string");
		if (isRecord(first) && typeof first.message === "string") return first.message;
	}
	return "";
}

function requestIdOf(headers: Headers, body: Record<string, unknown>): string | undefined {
	for (const name of ["request_id", "requestId"]) {
		const value = body[name];
		if (typeof value === "string" && value) return value;
	}
	for (const name of REQUEST_ID_HEADERS) {
		const value = headers.get(name);
		if (value) return value;
	}
	return undefined;
}

class OAuthHttp {
	private readonly fetchImpl: typeof globalThis.fetch;
	private readonly timeoutMs: number;

	constructor(fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS) {
		this.fetchImpl = fetchImpl;
		this.timeoutMs = timeoutMs;
	}

	async revoke(token: OAuthToken | undefined, clientId: string, url: string): Promise<LogoutResult> {
		let warning: string | undefined;
		if (token?.refresh_token) {
			try {
				await this.postForm(url, {
					token: token.refresh_token,
					token_type_hint: "refresh_token",
					client_id: clientId,
				});
			} catch (error) {
				warning = `撤销授权失败：${errorMessage(error)}`;
			}
		}
		return { token, warning };
	}

	/** 非 2xx 或带 error 字段的统一错误；消息只保留状态码、错误码与 request_id。 */
	rejected(
		code: string,
		status: number,
		requestId: string | undefined,
		body: Record<string, unknown>,
	): OAuthError {
		const description = descriptionOf(body);
		const detail = description ? `：${description}` : "";
		const request = requestId ? `（request_id=${requestId}）` : "";
		const label = code.startsWith("http_") ? code : `${code} HTTP ${status}`;
		const message = `OAuth 请求被拒绝（${label}）${detail}${request}`;
		return new OAuthError(code, message, { status, requestId });
	}

	/** 表单 POST：application/x-www-form-urlencoded，公共客户端不带 secret。 */
	async postForm(url: string, form: Record<string, string>): Promise<Record<string, unknown>> {
		const { status, body, requestId } = await this.send(url, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(form).toString(),
		});
		const error = typeof body.error === "string" ? body.error.trim() : "";
		if (status >= 400 || error) throw this.rejected(error || `http_${status}`, status, requestId, body);
		return body;
	}

	async send(
		url: string,
		init: { method?: string; headers?: Record<string, string>; body?: string },
	): Promise<{ status: number; body: Record<string, unknown>; requestId?: string }> {
		let response: Response;
		let text: string;
		try {
			response = await this.fetchImpl(url, {
				method: init.method ?? "GET",
				headers: { Accept: "application/json", ...init.headers },
				body: init.body,
				signal: AbortSignal.timeout(this.timeoutMs),
			});
			text = await response.text();
		} catch (error) {
			throw new OAuthError("network_error", `OAuth 请求失败：${errorMessage(error)}`);
		}

		let body: Record<string, unknown> = {};
		if (text.trim()) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new OAuthError("invalid_response", `OAuth 响应不是 JSON（HTTP ${response.status}）`, {
					status: response.status,
				});
			}
			if (!isRecord(parsed)) {
				throw new OAuthError("invalid_response", `OAuth 响应不是对象（HTTP ${response.status}）`, {
					status: response.status,
				});
			}
			body = parsed;
		}
		return { status: response.status, body, requestId: requestIdOf(response.headers, body) };
	}
}

/** Cloudflare 授权码 + 粘贴流程：PKCE、令牌换发与刷新、账号回填、撤销与按实例独立存放的令牌文件。 */
export class CloudflareOAuth {
	readonly instanceId: string;
	readonly tokenDir: string;
	readonly configPath: string;
	readonly lockTarget: string;

	private readonly config: CloudflareOAuthConfig;
	private readonly http: OAuthHttp;
	private readonly clock: () => number;
	private readonly accountsUrl: string;
	private readonly revokeUrl: string;
	private readonly env: NodeJS.ProcessEnv;
	private readonly pending = new Map<string, PendingLogin>();
	private refreshing: Promise<OAuthToken> | undefined;

	constructor(options: CloudflareOAuthOptions) {
		this.instanceId = assertInstanceId(options.instanceId);
		this.config = options.config;
		this.tokenDir = options.tokenDir ?? DEFAULT_TOKEN_DIR;
		this.configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
		this.lockTarget = options.lockTarget ?? oauthLockTarget(this.configPath);
		this.http = new OAuthHttp(options.fetch, options.timeoutMs);
		this.clock = options.clock ?? Date.now;
		this.accountsUrl = options.accountsUrl ?? DEFAULT_ACCOUNTS_URL;
		this.revokeUrl = options.revokeUrl ?? DEFAULT_REVOKE_URL;
		this.env = options.env ?? process.env;
	}

	/** 返回当前实例在目录里的令牌文件路径；尚无文件时返回 undefined。 */
	tokenPath(): string | undefined {
		return readInstanceOAuthToken(this.tokenDir, this.instanceId)?.path
			?? findInstanceTokenFiles(this.tokenDir, this.instanceId)[0];
	}

	/** 生成授权链接并把 state 与 code_verifier 留在内存，10 分钟过期。 */
	beginLogin(): { authorizeUrl: string; state: string; expiresAt: number } {
		const now = this.clock();
		for (const [state, pending] of this.pending) {
			if (now - pending.createdAt >= STATE_TTL_MS) this.pending.delete(state);
		}
		const state = randomBytes(16).toString("base64url");
		const verifier = createCodeVerifier();
		this.pending.set(state, { verifier, createdAt: now });
		return {
			authorizeUrl: buildAuthorizeUrl(this.config, state, codeChallenge(verifier)),
			state,
			expiresAt: now + STATE_TTL_MS,
		};
	}

	/** 用粘贴回来的授权码换令牌，按 <instanceId>+<accountId>.json 落盘并回填当前实例的 accountId。 */
	async completeLogin(code: string, state: string): Promise<LoginResult> {
		const verifier = this.takeVerifier(state);
		const previous = this.loadToken();
		const token = await this.exchangeCode(code, verifier);

		let warning: string | undefined;
		try {
			token.account_id = await this.fetchAccountId(token.access_token);
		} catch (error) {
			warning = `accountId 回填失败：${errorMessage(error)}`;
		}
		let updatedInstances: string[] = [];
		this.saveIfCurrent(previous, token, () => {
			const store = new ConfigStore(this.configPath);
			if (!token.account_id) {
				warning ??= "Cloudflare 未返回可用账号";
				if (previous || store.load(this.env).instances.find(item => item.id === this.instanceId)?.accountIdSetting) {
					throw new OAuthError("account_lookup_failed", `${warning}，未更改现有凭据或账号绑定`);
				}
				return undefined;
			}
			const binding = store.backfillCloudflareAccountId(token.account_id, this.env, { instanceId: this.instanceId });
			updatedInstances = binding.updatedInstances;
			return binding.rollback;
		});
		return { token, updatedInstances, warning };
	}

	/** 取可用于请求的 access token；60 秒内到期先刷新。 */
	async accessToken(expectedAccountId?: string): Promise<string> {
		const current = this.loadToken();
		if (!current) throw this.notLoggedIn();
		const token = this.isExpiring(current) ? await this.refreshToken() : current;
		if (expectedAccountId !== undefined && token.account_id !== expectedAccountId) {
			throw new OAuthError("credentials_changed", "OAuth 账号已切换，未向旧账号端点发送请求");
		}
		return token.access_token;
	}

	/** 刷新令牌；同一时刻只发一次请求，响应没有 refresh_token 时沿用旧值。 */
	async refreshToken(): Promise<OAuthToken> {
		const current = this.loadToken();
		if (!current) throw this.notLoggedIn();
		if (!current.refresh_token) {
			throw new OAuthError(
				"not_logged_in",
				`实例 ${this.instanceId} 的令牌没有 refresh_token，请重新授权：${this.tokenPath() ?? this.tokenDir}`,
			);
		}
		if (!this.refreshing) {
			this.refreshing = this.refresh(current).finally(() => {
				this.refreshing = undefined;
			});
		}
		return this.refreshing;
	}

	/** 撤销远端授权并删除当前实例的本地令牌；撤销失败也清除本地文件。 */
	async logout(): Promise<LogoutResult> {
		const token = takeInstanceToken(this.tokenDir, this.instanceId, this.lockTarget);
		return this.http.revoke(token, this.config.clientId, this.revokeUrl);
	}

	/** 读当前实例令牌文件；文件缺失或内容不合法时返回 undefined。 */
	loadToken(): OAuthToken | undefined {
		return readInstanceOAuthToken(this.tokenDir, this.instanceId)?.token;
	}

	/** 删除当前实例的令牌文件。 */
	clearToken(): void {
		clearInstanceOAuthTokens(this.tokenDir, this.instanceId, this.lockTarget);
	}

	private async refresh(current: OAuthToken): Promise<OAuthToken> {
		const body = await this.http.postForm(this.config.tokenUrl, {
			grant_type: "refresh_token",
			refresh_token: current.refresh_token,
			client_id: this.config.clientId,
		});
		const granted = parseGrant(
			body,
			{ refreshToken: current.refresh_token, scopes: current.scopes },
			this.clock(),
		);
		granted.account_id = current.account_id;
		this.saveIfCurrent(current, granted);
		return granted;
	}

	private async exchangeCode(code: string, verifier: string): Promise<OAuthToken> {
		const body = await this.http.postForm(this.config.tokenUrl, {
			grant_type: "authorization_code",
			code,
			redirect_uri: this.config.redirectUri,
			client_id: this.config.clientId,
			code_verifier: verifier,
		});
		return parseGrant(body, { refreshToken: "", scopes: [] }, this.clock());
	}

	/** 列出账号并取第一个的 id；没有账号时返回空字符串。 */
	private async fetchAccountId(accessToken: string): Promise<string> {
		const url = new URL(this.accountsUrl);
		url.searchParams.set("per_page", "50");
		const { status, body, requestId } = await this.http.send(url.toString(), {
			headers: { Authorization: `Bearer ${accessToken}` },
		});
		const result = body.result;
		if (status >= 400 || !Array.isArray(result)) {
			throw this.http.rejected("accounts_request_failed", status, requestId, body);
		}
		const first = result.find((item) => isRecord(item) && typeof item.id === "string");
		return isRecord(first) && typeof first.id === "string" ? first.id : "";
	}

	private saveIfCurrent(previous: OAuthToken | undefined, token: OAuthToken, beforePublish?: BeforeTokenPublish): void {
		withOAuthLock(this.tokenDir, () => {
			if (!isDeepStrictEqual(previous, this.loadToken())) {
				throw new OAuthError("credentials_changed", "此实例的 OAuth 凭据已变更，本次结果未使用");
			}
			installToken(this.tokenDir, this.instanceId, token, beforePublish);
		}, this.lockTarget);
	}

	private isExpiring(token: OAuthToken): boolean {
		return token.expires_at * 1000 - this.clock() <= REFRESH_MARGIN_SECONDS * 1000;
	}

	private takeVerifier(state: string): string {
		const pending = this.pending.get(state);
		this.pending.delete(state);
		if (!pending) {
			throw new OAuthError("invalid_state", "授权流程状态不匹配，请重新发起授权");
		}
		if (this.clock() - pending.createdAt >= STATE_TTL_MS) {
			throw new OAuthError("invalid_state", "授权流程已超过 10 分钟，请重新发起授权");
		}
		return pending.verifier;
	}

	private notLoggedIn(): OAuthError {
		return new OAuthError(
			"not_logged_in",
			`实例 ${this.instanceId} 尚未登录 Cloudflare，未找到令牌文件（目录：${this.tokenDir}）`,
		);
	}

}
