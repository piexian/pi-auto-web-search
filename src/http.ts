import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { joinUrl } from "./base-url.ts";
import { callableInstance } from "./config.ts";
import type { ErrorClass, LoadedConfig, ResolvedInstance } from "./config.ts";
import { KeyPool, KeyPoolExhausted, cooldownClassFor, maskKey, type CooldownClass, type KeyState } from "./key-pool.ts";
import { QuotaStorageError, UsageStore, type QuotaReservation } from "./key-quota.ts";
import type { PresetId } from "./presets.ts";
import { resolveSecret } from "./secrets.ts";

/** 一次调用失败的原因分类，取值与配置里的 failover.on / stopOn 一致。 */
export function classifyStatus(status: number): ErrorClass {
	if (status === 401 || status === 403) return "auth";
	if (status === 402 || status === 432 || status === 433) return "quota";
	if (status === 408) return "timeout";
	if (status === 429) return "rateLimit";
	if (status >= 500) return "server";
	return "invalidRequest";
}

/** 解析 Retry-After：秒数或 HTTP 日期；无效值返回 undefined。 */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
	if (!value) return undefined;
	const text = value.trim();
	if (!text) return undefined;
	if (/^\d+$/.test(text)) return Number(text);
	const at = Date.parse(text);
	if (Number.isNaN(at)) return undefined;
	return Math.max(0, Math.ceil((at - now) / 1000));
}

/** 传输层失败的统一错误：实例、状态码、分类、重试间隔与上游请求 id。 */
export class ProviderError extends Error {
	readonly instance: string;
	readonly status?: number;
	readonly code: ErrorClass;
	readonly quotaStorageError?: QuotaStorageError;
	readonly retryAfter?: number;
	readonly requestId?: string;
	/** 链上没有尝试的实例，failover 提前结束或取消时一并带出。 */
	readonly unattempted: ProviderSkip[];
	readonly skipped: string[];
	/** 记录每个失败候选及失败阶段，按实际顺序排列。 */
	readonly attempts: ProviderAttempt[];
	/** 参数能力预筛阶段跳过的供应商与缺口（仅供应商级信息）。 */
	readonly prefiltered: PrefilteredSkip[];

	constructor(init: {
		instance: string;
		code: ErrorClass;
		message: string;
		status?: number;
		quotaStorageError?: QuotaStorageError;
		retryAfter?: number;
		requestId?: string;
		unattempted?: ProviderSkip[];
		skipped?: string[];
		attempts?: ProviderAttempt[];
		prefiltered?: PrefilteredSkip[];
	}) {
		super(init.message);
		this.name = "ProviderError";
		this.instance = init.instance;
		this.code = init.code;
		this.status = init.status;
		this.quotaStorageError = init.quotaStorageError;
		this.retryAfter = init.retryAfter;
		this.requestId = init.requestId;
		this.unattempted = init.unattempted ?? [];
		this.skipped = init.skipped ?? [];
		this.attempts = init.attempts ?? [];
		this.prefiltered = init.prefiltered ?? [];
	}
}

/** 参数能力预筛阶段跳过的供应商与缺口；只含 preset 与固定缺口名。 */
export type PrefilteredSkip = {
	provider: PresetId;
	gaps: string[];
};

/** 一次失败尝试：实例、供应商、错误分类与拦截后的消息。 */
export interface ProviderAttempt {
	instance: string;
	provider: PresetId;
	/** 失败发生在构造参数、本地准备还是业务请求发出之后。 */
	stage: "build" | "prepare" | "request";
	code: ErrorClass;
	status?: number;
	message: string;
}

/** 链上没有尝试的实例；带上 provider 让失败输出不必再查配置。 */
export interface ProviderSkip {
	instance: string;
	provider: PresetId;
}

/** 一次请求的目标：实例、端点、方法、参数。 */
export interface RequestSpec {
	instance: ResolvedInstance;
	/** 以 / 开头时直接当路径用，否则取实例的 paths 键。 */
	path: string;
	/** 业务操作，用于区分同一路径配置下的搜索和抓取。 */
	operation?: "search" | "fetch";
	method?: "GET" | "POST";
	body?: Record<string, unknown>;
	query?: Record<string, string | number | boolean | undefined>;
	/** crawl 用更长的超时。 */
	kind?: "default" | "crawl";
	/** 覆盖本次请求的超时毫秒数。 */
	timeoutMs?: number;
}

export interface RequestOptions {
	/** 调用方取消信号，与本次请求的超时信号一起生效。 */
	signal?: AbortSignal;
}

/** 限流窗口元数据；reset 是 epoch 秒。 */
export interface RateLimitInfo {
	limit?: number;
	remaining?: number;
	reset?: number;
}

/** 成功响应；data 是解析后的 JSON，解析不了时保留原文。 */
export interface ProviderResponse<T = unknown> {
	instance: string;
	status: number;
	data: T;
	requestId?: string;
	/** 限流窗口元数据，AnySearch 等供应商从响应头带回。 */
	rateLimit?: RateLimitInfo;
	/** 实际使用凭证的摘要。 */
	keyMasked?: string;
	/** 此前失败的候选实例，仅供本地诊断。 */
	attempts?: ProviderAttempt[];
	/** 本次调用跳过的实例说明（含冷却中实例），仅供本地诊断。 */
	skipped?: string[];
	/** 链上排在本次命中实例之后尚未尝试的实例。 */
	unattempted?: ProviderSkip[];
	/** 换过实例后成功。 */
	degraded?: boolean;
}

export interface HttpClientOptions {
	env?: NodeJS.ProcessEnv;
	/** 全局 User-Agent 覆盖，优先级低于实例、高于环境变量。 */
	userAgent?: string;
	fetch?: typeof globalThis.fetch;
	clock?: () => number;
	/** Cloudflare OAuth 令牌来源；仅在 cloudflare sdk 实例未配置静态 keys 时使用。 */
	cloudflareOAuth?: { accessToken(instanceId: string, expectedAccountId?: string): Promise<string> };
	onInstanceFailure?: (failure: ProviderAttempt) => void;
	/** 按密钥的调用次数限额存储；省略时使用仅内存实例。 */
	usage?: UsageStore;
}

/** 排队中的请求被取消时抛这个错误，避免把取消当成网络失败。 */
function abortError(): Error {
	const error = new Error("请求已取消");
	error.name = "AbortError";
	return error;
}

interface Waiter {
	/** 拿到名额时调用，附带归还名额的函数。 */
	grant(release: () => void): void;
}

/** 每个实例一个信号量，限制同时在途的请求数；排队中被取消会立即退出队列。 */
class Semaphore {
	private active = 0;
	private readonly waiting: Waiter[] = [];
	private readonly limit: number;

	constructor(limit: number) {
		this.limit = limit;
	}

	async acquire(signal?: AbortSignal): Promise<() => void> {
		if (signal?.aborted) throw abortError();
		if (this.active < this.limit) {
			this.active += 1;
			return () => this.release();
		}

		return new Promise<() => void>((resolve, reject) => {
			const waiter: Waiter = {
				grant: (release) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(release);
				},
			};
			const onAbort = (): void => {
				const index = this.waiting.indexOf(waiter);
				if (index >= 0) this.waiting.splice(index, 1);
				reject(abortError());
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			this.waiting.push(waiter);
		});
	}

	private release(): void {
		const next = this.waiting.shift();
		if (next) {
			next.grant(() => this.release());
			return;
		}
		this.active -= 1;
	}
}

const REQUEST_ID_HEADERS = ["x-request-id", "x-msh-track-id", "x-tavily-request-id", "x-proxy-request-id", "cf-ray"];

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

let defaultUserAgentCache: string | undefined;

/** 读取 pi 宿主版本；解析不到时降级，不抛错。 */
function piVersion(): string | undefined {
	try {
		let directory = dirname(fileURLToPath(import.meta.resolve(PI_PACKAGE)));
		for (let depth = 0; depth < 6; depth++) {
			const candidate = join(directory, "package.json");
			if (existsSync(candidate)) {
				const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; version?: string };
				if (parsed.name === PI_PACKAGE) return parsed.version;
			}
			const parent = dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	} catch {
		return undefined;
	}
	return undefined;
}

/** 默认 User-Agent：pi/<版本> (<platform>; node/<版本>; <arch>)。 */
export function defaultUserAgent(): string {
	if (defaultUserAgentCache === undefined) {
		const version = piVersion();
		const identity = version ? `pi/${version}` : "pi";
		defaultUserAgentCache = `${identity} (${process.platform}; node/${process.version}; ${process.arch})`;
	}
	return defaultUserAgentCache;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBodyText(text: string): unknown {
	if (!text.trim()) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

function errorDetail(data: unknown): string | undefined {
	if (typeof data === "string") return data.trim().slice(0, 200) || undefined;
	if (!isRecord(data)) return undefined;
	for (const name of ["detail", "message", "error_description", "error"]) {
		const value = data[name];
		if (typeof value === "string" && value.trim()) return value.trim();
		if (isRecord(value)) {
			const nested = errorDetail(value);
			if (nested) return nested;
		}
	}
	return undefined;
}

function classifyResponseError({ instance, operation }: RequestSpec, status: number, data: unknown): ErrorClass {
	const fallback = classifyStatus(status);
	if (instance.preset.id !== "kimi" || !operation || !isRecord(data) || !isRecord(data.error)) return fallback;

	const { type, code } = data.error;
	if (status === 403 && operation === "fetch" && type === "security_risk") return "invalidRequest";

	const quotaExceeded = type === "exceeded_current_quota_error" || code === "exceeded_current_quota_error";
	if (status === 429 && (operation === "search" || operation === "fetch") && quotaExceeded) return "quota";
	return fallback;
}

function responseMessage(status: number, data: unknown, text: string): string {
	// AnySearch 的 402 body 可能带新生成的凭据，只保留状态码。
	if (status === 402) return "HTTP 402: 额度不足";
	const detail = errorDetail(data) ?? text.trim().slice(0, 200);
	return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

function requestIdOf(headers: Headers, data: unknown): string | undefined {
	if (!isRecord(data)) return headerRequestId(headers);
	for (const name of ["request_id", "requestId"]) {
		const value = data[name];
		if (typeof value === "string" && value) return value;
	}
	// 腾讯云把 RequestId 放在 Response 信封里。
	const envelope = isRecord(data.Response) ? data.Response : undefined;
	const nested = envelope?.RequestId;
	if (typeof nested === "string" && nested) return nested;
	return headerRequestId(headers);
}

function headerRequestId(headers: Headers): string | undefined {
	for (const name of REQUEST_ID_HEADERS) {
		const value = headers.get(name);
		if (value) return value;
	}
	return undefined;
}

/** 数值响应头；缺失或非法时返回 undefined。 */
function numberHeader(headers: Headers, name: string): number | undefined {
	const value = headers.get(name);
	if (!value) return undefined;
	const parsed = Number(value.trim());
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** 限流元数据；响应头一个都没有时返回 undefined。 */
function rateLimitOf(headers: Headers): RateLimitInfo | undefined {
	const limit = numberHeader(headers, "x-ratelimit-limit");
	const remaining = numberHeader(headers, "x-ratelimit-remaining");
	const reset = numberHeader(headers, "x-ratelimit-reset");
	if (limit === undefined && remaining === undefined && reset === undefined) return undefined;
	return { limit, remaining, reset };
}

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

/** 传输层：凭证池、并发闸门、超时与取消、鉴权落点、错误分类与换供应商。 */
export class HttpClient {
	private readonly config: LoadedConfig;
	private readonly env: NodeJS.ProcessEnv;
	private readonly globalUserAgent?: string;
	private readonly fetchImpl: typeof globalThis.fetch;
	private readonly clock: () => number;
	private readonly cloudflareOAuth?: HttpClientOptions["cloudflareOAuth"];
	private readonly onInstanceFailure?: HttpClientOptions["onInstanceFailure"];
	private readonly usage: UsageStore;
	private readonly pools = new Map<string, { signature: string; pool: KeyPool }>();
	private readonly instanceCooldowns = new Map<string, { until: number; reason: CooldownClass }>();
	private readonly semaphores = new Map<string, Semaphore>();
	private readonly instances: Map<string, ResolvedInstance>;

	constructor(config: LoadedConfig, options: HttpClientOptions = {}) {
		this.config = config;
		this.env = options.env ?? process.env;
		this.globalUserAgent = options.userAgent ?? config.userAgent;
		this.fetchImpl = options.fetch ?? globalThis.fetch;
		this.clock = options.clock ?? Date.now;
		this.cloudflareOAuth = options.cloudflareOAuth;
		this.onInstanceFailure = options.onInstanceFailure;
		this.usage = options.usage ?? new UsageStore({ clock: this.clock });
		this.instances = new Map(config.instances.map((instance) => [instance.id, instance]));
	}

	/** 按链逐个尝试实例；全凭证冷却中的实例在存在健康候选时暂时跳过且不计入 maxAttempts。 */
	async execute(
		chain: string[],
		build: (instance: ResolvedInstance) => RequestSpec,
		options: RequestOptions & { skipped?: string[]; prefiltered?: PrefilteredSkip[] } = {},
		check?: (response: ProviderResponse) => void,
	): Promise<ProviderResponse> {
		const allCandidates = chain
			.map((id) => this.instances.get(id))
			.filter((instance): instance is ResolvedInstance => instance !== undefined)
			.filter(callableInstance);
		if (allCandidates.length === 0) {
			const detail = chain.length === 0 ? "链为空" : `${chain.join(", ")} 未启用或未配置`;
			throw new ProviderError({
				instance: chain[0] ?? "",
				code: "invalidRequest",
				message: `没有可调用的实例：${detail}`,
			});
		}

		const now = this.clock();
		const healthy: ResolvedInstance[] = [];
		const cooling: { instance: ResolvedInstance; until: number }[] = [];
		for (const instance of allCandidates) {
			const until = this.cooldownUntil(instance, now);
			if (until !== undefined) cooling.push({ instance, until });
			else healthy.push(instance);
		}

		const skipped = [...(options.skipped ?? [])];
		let candidates: ResolvedInstance[];
		if (healthy.length > 0) {
			candidates = healthy;
			for (const item of cooling) {
				const left = Math.max(1, Math.ceil((item.until - now) / 1000));
				skipped.push(`已跳过 ${item.instance.id}：冷却中（剩余 ${left}s）`);
			}
		} else {
			// 所有候选都在冷却期时，按最早到期顺序兜底尝试，避免整条链永久锁死。
			candidates = [...cooling]
				.sort((left, right) => left.until - right.until)
				.map((item) => item.instance);
		}

		const failover = this.config.failover;
		const limit = failover.enabled
			? (failover.maxAttempts === undefined ? candidates.length : Math.min(failover.maxAttempts, candidates.length))
			: 1;
		const attempts: ProviderAttempt[] = [];
		let tried = 0;
		let nextIndex = 0;
		let lastError: ProviderError | undefined;

		for (let index = 0; index < candidates.length; index += 1) {
			if (tried >= limit) {
				nextIndex = index;
				break;
			}
			const instance = candidates[index]!;
			if (options.signal?.aborted) {
				throw abortedRequest(instance.id, skipsOf(candidates.slice(index)), attempts, skipped, options.prefiltered);
			}

			let spec: RequestSpec | undefined;
			let dispatched = false;
			try {
				spec = build(instance);
				const response = await this.request(spec, options, check, () => { dispatched = true; });
				this.instanceCooldowns.delete(instance.id);
				response.attempts = attempts;
				response.skipped = skipped;
				response.unattempted = skipsOf(candidates.slice(index + 1));
				if (attempts.length > 0 || (cooling.length > 0 && allCandidates[0]?.id !== instance.id)) {
					response.degraded = true;
				}
				return response;
			} catch (error) {
				nextIndex = index + 1;
				const stopForStorage = (storage: QuotaStorageError) => new ProviderError({
					instance: instance.id, code: "invalidRequest", message: storage.message, quotaStorageError: storage,
					attempts, skipped, unattempted: skipsOf(candidates.slice(dispatched ? index + 1 : index)),
					prefiltered: options.prefiltered,
				});
				if (error instanceof QuotaStorageError) throw stopForStorage(error);
				const failure = toProviderError(instance.id, error);
				// 取消不是供应商失败：已发生的尝试照常带出，取消本身只报一次。
				if (!failure.quotaStorageError && (failure.code === "aborted" || options.signal?.aborted)) {
					const remaining = candidates.slice(dispatched ? index + 1 : index);
					throw abortedRequest(instance.id, skipsOf(remaining), attempts, skipped, options.prefiltered);
				}
				if (failure.code !== "aborted") {
					const hop: ProviderAttempt = {
						stage: dispatched ? "request" : spec ? "prepare" : "build",
						instance: instance.id, provider: instance.preset.id,
						code: failure.code, status: failure.status, message: failure.message,
					};
					attempts.push(hop);
					this.onInstanceFailure?.(hop);
					if (dispatched) {
						tried += 1;
						this.recordInstanceCooldown(instance, failure);
					}
				}
				if (failure.quotaStorageError) throw stopForStorage(failure.quotaStorageError);
				lastError = failure;
				if (!this.shouldContinue(instance, failure)) break;
			}
			nextIndex = index + 1;
		}

		const remaining = skipsOf(candidates.slice(nextIndex));
		// 只失败一个实例时沿用它的原话，但仍把这条尝试链留在错误里。
		if (lastError && attempts.length === 1 && remaining.length === 0) {
			throw new ProviderError({
				instance: lastError.instance,
				code: lastError.code,
				status: lastError.status,
				retryAfter: lastError.retryAfter,
				requestId: lastError.requestId,
				message: lastError.message,
				skipped,
				attempts,
				prefiltered: options.prefiltered,
			});
		}

		const summary = attempts.map((item) => `${item.instance}: ${item.code} ${item.message}`).join("；");
		throw new ProviderError({
			instance: lastError?.instance ?? candidates[0]?.id ?? "",
			code: lastError?.code ?? "invalidRequest",
			status: lastError?.status,
			retryAfter: lastError?.retryAfter,
			message: aggregateMessage(remaining, summary),
			requestId: lastError?.requestId,
			unattempted: remaining,
			skipped,
			attempts,
			prefiltered: options.prefiltered,
		});
	}

	/** 单实例请求；同一实例内按需换凭证，超本地密钥限额时硬拦截不发请求，失败抛 ProviderError。 */
	async request(
		spec: RequestSpec,
		options: RequestOptions = {},
		check?: (response: ProviderResponse) => void,
		onDispatch?: () => void,
	): Promise<ProviderResponse> {
		const instance = spec.instance;
		const retrySameInstance = instance.retrySameInstance
			?? (instance.mode === "pool" ? 0 : this.config.failover.retrySameInstance);
		if (instance.usesCloudflareOAuth && this.cloudflareOAuth) {
			let token: string;
			try {
				const expectedAccountId = instance.accountIdFromOAuth ? instance.accountId ?? "" : undefined;
				token = await this.cloudflareOAuth.accessToken(instance.id, expectedAccountId);
			} catch (error) {
				throw new ProviderError({
					instance: instance.id,
					code: "auth",
					message: errorMessage(error),
				});
			}
			let retries = 0;
			for (;;) {
				try {
					const response = await this.attempt(spec, token, options, onDispatch);
					check?.(response);
					return response;
				} catch (error) {
					const failure = toProviderError(instance.id, error);
					if (canRetrySameKey(failure, retries, retrySameInstance)) {
						retries += 1;
						continue;
					}
					throw failure;
				}
			}
		}
		const keys = this.resolveKeys(instance);
		const pool = this.poolFor(instance, keys);
		const attempted = new Set<string>();
		const quotaBlocked = new Set<string>();
		let lastError: ProviderError | undefined;

		for (;;) {
			let key: string | undefined;
			let reservation: QuotaReservation | undefined;
			try {
				const picked = this.acquireWithQuota(instance, pool, keys, attempted, quotaBlocked);
				key = picked.key;
				reservation = picked.reservation;
			} catch (error) {
				if (error instanceof QuotaStorageError) {
					if (lastError) throw new ProviderError({ ...lastError, message: lastError.message, quotaStorageError: error });
					throw error;
				}
				if (error instanceof KeyPoolExhausted && quotaBlocked.size > 0 && !lastError && instance.keyQuota) {
					throw new ProviderError({
						instance: instance.id,
						code: "quota",
						message: this.usage.exhaustedMessage(instance.id, instance.preset.id, keys, instance.keyQuota),
					});
				}
				throw withExhaustedInfo(instance.id, error, lastError, quotaBlocked.size);
			}

			let sameKeyRetries = 0;
			let settlementStarted = false;
			try {
				for (;;) {
					let response: ProviderResponse;
					try {
						response = await this.attempt(spec, key, options, onDispatch);
						check?.(response);
					} catch (error) {
						const failure = toProviderError(instance.id, error);
						lastError = failure;
						if (pool && key !== undefined) pool.markFailure(key, failure.code, failure.retryAfter);

						// 同凭证重试仅用于 5xx/网络失败且无 Retry-After 的场景；超时不重试，避免重复计费。
						if (canRetrySameKey(failure, sameKeyRetries, retrySameInstance)) {
							sameKeyRetries += 1;
							continue;
						}

						// 超时时请求可能已到达上游并计费，保守计入额度；其他明确未计费错误释放预占。
						settlementStarted = true;
						try {
							if (failure.code === "timeout") reservation?.commit();
							else reservation?.release();
						} catch (storage) {
							if (!(storage instanceof QuotaStorageError)) throw storage;
							throw new ProviderError({ ...failure, message: failure.message, quotaStorageError: storage });
						}

						if (!pool || !ROTATABLE.has(failure.code)) throw failure;
						break;
					}

					if (pool && key !== undefined) pool.markSuccess(key);
					settlementStarted = true;
					reservation?.commit();
					return response;
				}
			} finally {
				if (!settlementStarted) reservation?.release();
			}
		}
	}

	private acquireWithQuota(
		instance: ResolvedInstance,
		pool: KeyPool | undefined,
		keys: string[],
		attempted: Set<string>,
		quotaBlocked: Set<string>,
	): { key: string | undefined; reservation?: QuotaReservation } {
		const excluded = new Set<string>([...attempted, ...quotaBlocked]);
		for (;;) {
			const key = takeKey(instance, pool, keys, excluded);
			if (key === undefined) return { key: undefined };
			if (!instance.keyQuota) {
				attempted.add(key);
				return { key };
			}
			const reservation = this.usage.tryReserve(instance.preset.id, key, instance.keyQuota);
			if (reservation) {
				attempted.add(key);
				return { key, reservation };
			}
			quotaBlocked.add(key);
		}
	}

	/** 实例凭证状态快照；pool 模式不在插件侧建池，返回空数组。 */
	poolState(instanceId: string): KeyState[] {
		return this.pools.get(instanceId)?.pool.snapshot() ?? [];
	}

	/** 实例当前的剩余冷却秒数（涵盖凭证池冷却与无池实例冷却），未冷却返回 0。 */
	cooldownSecondsLeft(instanceId: string): number {
		const now = this.clock();
		let maxSeconds = 0;
		const poolStates = this.pools.get(instanceId)?.pool.snapshot() ?? [];
		for (const state of poolStates) {
			if (state.cooling && state.cooldownSecondsLeft > maxSeconds) maxSeconds = state.cooldownSecondsLeft;
		}
		const inst = this.instanceCooldowns.get(instanceId);
		if (inst && inst.until > now) {
			const seconds = Math.max(1, Math.ceil((inst.until - now) / 1000));
			if (seconds > maxSeconds) maxSeconds = seconds;
		}
		return maxSeconds;
	}

	private cooldownUntil(instance: ResolvedInstance, now: number): number | undefined {
		if (instance.cooldownSeconds === 0) return undefined;
		const poolUntil = this.pools.get(instance.id)?.pool.allCoolingUntil();
		if (poolUntil !== undefined && poolUntil > now) return poolUntil;
		const inst = this.instanceCooldowns.get(instance.id);
		if (inst && inst.until > now) return inst.until;
		return undefined;
	}

	/** 无 KeyPool 的实例（pool、匿名、OAuth）在收到 Retry-After 或冷却类失败时记录实例级冷却。 */
	private recordInstanceCooldown(instance: ResolvedInstance, failure: ProviderError): void {
		if (instance.cooldownSeconds === 0) return;
		if (this.pools.has(instance.id)) return;
		const hasRetryAfter = failure.retryAfter !== undefined && failure.retryAfter > 0;
		const reason = cooldownClassFor(failure.code) ?? (hasRetryAfter ? "RETRY_AFTER" : undefined);
		if (!reason) return;
		const seconds = failure.retryAfter !== undefined ? failure.retryAfter : instance.cooldownSeconds;
		if (seconds <= 0) return;
		this.instanceCooldowns.set(instance.id, { until: this.clock() + seconds * 1000, reason });
	}

	private shouldContinue(instance: ResolvedInstance, failure: ProviderError): boolean {
		const failover = this.config.failover;
		if (!failover.enabled || !instance.failover) return false;
		if (failover.stopOn.includes(failure.code)) return false;
		return failover.on.includes(failure.code);
	}

	private resolveKeys(instance: ResolvedInstance): string[] {
		const keys = instance.keys
			.map((key) => resolveSecret(key, this.env))
			.filter((key): key is string => key !== undefined && key !== "");
		return instance.mode === "pool" ? keys.slice(0, 1) : keys;
	}

	private poolFor(instance: ResolvedInstance, keys: string[]): KeyPool | undefined {
		if (instance.mode === "pool" || keys.length === 0) return undefined;
		const signature = `${instance.cooldownSeconds}\u0000${keys.join("\u0000")}`;
		const cached = this.pools.get(instance.id);
		if (cached && cached.signature === signature) return cached.pool;
		const pool = new KeyPool(keys, { cooldownSeconds: instance.cooldownSeconds, clock: this.clock });
		this.pools.set(instance.id, { signature, pool });
		return pool;
	}

	private semaphore(instance: ResolvedInstance): Semaphore {
		let semaphore = this.semaphores.get(instance.id);
		if (!semaphore) {
			semaphore = new Semaphore(instance.concurrency);
			this.semaphores.set(instance.id, semaphore);
		}
		return semaphore;
	}

	/** 空字符串按契约表示不带标识；fetch 无法省略该头，只能发空值覆盖运行时默认的 node。 */
	private userAgentFor(instance: ResolvedInstance): string | undefined {
		const sources = [instance.userAgent, this.globalUserAgent, this.env.PI_SEARCH_USER_AGENT];
		for (const raw of sources) {
			if (raw === undefined) continue;
			if (raw.trim() === "") return "";
			const resolved = raw.includes("$") ? resolveSecret(raw, this.env) : raw;
			if (resolved === undefined) continue;
			return resolved.trim() === "" ? "" : resolved;
		}
		return defaultUserAgent();
	}

	private resolvePath(instance: ResolvedInstance, path: string): string {
		const template = path.startsWith("/") ? path : instance.paths[path];
		if (!template) throw invalidRequest(instance.id, `实例没有路径 ${path}`);
		if (!template.includes("{accountId}")) return template;
		if (!instance.accountId) throw invalidRequest(instance.id, "实例缺少 accountId");
		return template.replaceAll("{accountId}", instance.accountId);
	}

	private buildRequest(
		spec: RequestSpec,
		key: string | undefined,
	): { url: string; headers: Record<string, string>; body?: string } {
		const instance = spec.instance;
		const auth = instance.auth;
		if (auth.type !== "none" && key === undefined) throw invalidRequest(instance.id, "凭证未解析");

		const url = new URL(joinUrl(instance.baseUrl, this.resolvePath(instance, spec.path)));
		for (const [name, value] of Object.entries(spec.query ?? {})) {
			if (value !== undefined) url.searchParams.set(name, String(value));
		}

		const headers: Record<string, string> = { Accept: "application/json" };
		const userAgent = this.userAgentFor(instance);
		if (userAgent !== undefined) headers["User-Agent"] = userAgent;

		if (key !== undefined && auth.type !== "none") {
			if (auth.type === "bearer") {
				headers.Authorization = `Bearer ${key}`;
			} else {
				const name = auth.name;
				if (!name) throw invalidRequest(instance.id, `鉴权 ${auth.type} 缺少字段名`);
				if (auth.type === "header") headers[name] = key;
				else if (auth.type === "query") url.searchParams.set(name, key);
			}
		}

		let body = spec.body === undefined ? undefined : { ...spec.body };
		if (key !== undefined && auth.type === "body" && auth.name) body = { ...(body ?? {}), [auth.name]: key };

		const payload = body === undefined ? undefined : JSON.stringify(body);
		if (payload !== undefined) headers["Content-Type"] = "application/json";
		return { url: url.toString(), headers, body: payload };
	}

	private async attempt(
		spec: RequestSpec,
		key: string | undefined,
		options: RequestOptions,
		onDispatch?: () => void,
	): Promise<ProviderResponse> {
		const instance = spec.instance;
		let release: (() => void) | undefined;
		let timedOut = false;
		let timer: NodeJS.Timeout | undefined;
		const controller = new AbortController();
		const onCallerAbort = () => controller.abort();
		const timeoutMs = spec.timeoutMs
			?? (spec.kind === "crawl"
				? this.config.limits.crawlTimeoutMs
				: (instance.timeoutMs ?? this.config.limits.timeoutMs));

		try {
			release = await this.semaphore(instance).acquire(options.signal);
			if (options.signal?.aborted) throw abortedRequest(instance.id);
			timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
			}, timeoutMs);
			options.signal?.addEventListener("abort", onCallerAbort, { once: true });
			const request = this.buildRequest(spec, key);
			onDispatch?.();
			const response = await this.fetchImpl(request.url, {
				method: spec.method ?? "GET",
				headers: request.headers,
				body: request.body,
				signal: controller.signal,
			});
			const text = await response.text();
			const data = parseBodyText(text);
			const requestId = requestIdOf(response.headers, data);

			if (!response.ok) {
				throw new ProviderError({
					instance: instance.id,
					status: response.status,
					code: classifyResponseError(spec, response.status, data),
					message: responseMessage(response.status, data, text),
					retryAfter: parseRetryAfter(response.headers.get("retry-after"), this.clock()),
					requestId,
				});
			}

			return {
				instance: instance.id,
				status: response.status,
				data,
				requestId,
				rateLimit: rateLimitOf(response.headers),
				keyMasked: key === undefined ? undefined : maskKey(key),
			};
		} catch (error) {
			throw toTransportError(instance.id, error, timedOut, options.signal, timeoutMs);
		} finally {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onCallerAbort);
			release?.();
		}
	}
}

/** 同一实例内换凭证的失败类：冷却类与 5xx。 */
const ROTATABLE: ReadonlySet<ErrorClass> = new Set<ErrorClass>(["auth", "quota", "rateLimit", "server"]);

function canRetrySameKey(failure: ProviderError, retries: number, limit: number): boolean {
	if (retries >= limit || failure.retryAfter !== undefined) return false;
	if (failure.code === "server") return failure.status !== undefined && failure.status >= 500;
	if (failure.code === "network") return failure.status === undefined;
	return false;
}

function takeKey(
	instance: ResolvedInstance,
	pool: KeyPool | undefined,
	keys: string[],
	attempted: Set<string>,
): string | undefined {
	if (instance.auth.type === "none" && keys.length === 0) return undefined;

	if (!pool) {
		// pool 模式只有一个凭证，轮询在上游。
		const key = keys[0];
		if (key === undefined) throw invalidRequest(instance.id, "凭证未解析，检查环境变量");
		if (attempted.has(key)) throw new KeyPoolExhausted(1);
		attempted.add(key);
		return key;
	}

	const key = pool.acquire(attempted);
	attempted.add(key);
	return key;
}

function invalidRequest(instance: string, message: string): ProviderError {
	return new ProviderError({ instance, code: "invalidRequest", message });
}

/** 调用方取消时的统一错误；已发生的尝试与未尝试的实例一并带出，取消本身不算供应商失败。 */
function abortedRequest(
	instance: string,
	remaining: ProviderSkip[] = [],
	attempts: ProviderAttempt[] = [],
	skipped: string[] = [],
	prefiltered: PrefilteredSkip[] = [],
): ProviderError {
	return new ProviderError({ instance, code: "aborted", message: "请求已取消", unattempted: remaining, attempts, skipped, prefiltered });
}

/** 把链上剩下的实例映射成实例与供应商，用于失败输出。 */
function skipsOf(instances: ResolvedInstance[]): ProviderSkip[] {
	return instances.map((instance) => ({ instance: instance.id, provider: instance.preset.id }));
}

/** 池内凭证都已尝试时，把池大小与本地限额拦截数补进最后一次失败的信息里。 */
function withExhaustedInfo(
	instanceId: string,
	error: unknown,
	lastError: ProviderError | undefined,
	quotaBlockedCount = 0,
): ProviderError {
	if (error instanceof KeyPoolExhausted) {
		const quotaNote = quotaBlockedCount > 0 ? `；其中 ${quotaBlockedCount} 组已达本地调用限额` : "";
		if (!lastError) return new ProviderError({ instance: instanceId, code: "auth", message: `${error.message}${quotaNote}` });
		return new ProviderError({
			instance: instanceId,
			code: lastError.code,
			status: lastError.status,
			retryAfter: lastError.retryAfter,
			requestId: lastError.requestId,
			message: `${lastError.message}；${error.message}${quotaNote}`,
		});
	}
	return lastError ?? toProviderError(instanceId, error);
}

function toProviderError(instanceId: string, error: unknown): ProviderError {
	if (error instanceof ProviderError) return error;
	if (error instanceof KeyPoolExhausted) {
		return new ProviderError({ instance: instanceId, code: "auth", message: error.message });
	}
	return new ProviderError({ instance: instanceId, code: "network", message: errorMessage(error) });
}

function toTransportError(
	instanceId: string,
	error: unknown,
	timedOut: boolean,
	signal: AbortSignal | undefined,
	timeoutMs: number,
): ProviderError {
	if (error instanceof ProviderError) return error;
	if (signal?.aborted) return abortedRequest(instanceId);
	if (timedOut) {
		return new ProviderError({ instance: instanceId, code: "timeout", message: `请求超过 ${timeoutMs}ms 未完成` });
	}
	return new ProviderError({ instance: instanceId, code: "network", message: `连接失败：${errorMessage(error)}` });
}

function aggregateMessage(remaining: ProviderSkip[], summary: string): string {
	const detail = summary || "没有尝试任何实例";
	if (remaining.length === 0) return `实例全部失败：${detail}`;
	return `已尝试的实例都失败：${detail}；未尝试：${remaining.map((item) => item.instance).join(", ")}`;
}
