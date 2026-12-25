import type { ErrorClass } from "./config.ts";

/** 会让凭证进入冷却的错误类，与 plan 的 AUTH / QUOTA / RATE_LIMIT 及 Retry-After 对应。 */
export type CooldownClass = "AUTH" | "QUOTA" | "RATE_LIMIT" | "RETRY_AFTER";

const COOLDOWN_CLASSES: Readonly<Record<ErrorClass, CooldownClass | undefined>> = {
	auth: "AUTH",
	quota: "QUOTA",
	rateLimit: "RATE_LIMIT",
	server: undefined,
	network: undefined,
	timeout: undefined,
	invalidRequest: undefined,
	aborted: undefined,
};

/** 错误类对应的冷却分类；不进冷却的错误类返回 undefined。 */
export function cooldownClassFor(errorClass: ErrorClass): CooldownClass | undefined {
	return COOLDOWN_CLASSES[errorClass];
}

/** 本次请求里池内凭证都已尝试过。 */
export class KeyPoolExhausted extends Error {
	readonly size: number;

	constructor(size: number) {
		super(`本次请求的所有凭证都已尝试（池内共 ${size} 个）`);
		this.name = "KeyPoolExhausted";
		this.size = size;
	}
}

/** 凭证摘要，日志与面板只显示前四位。 */
export function maskKey(key: string): string {
	return key.length > 6 ? `${key.slice(0, 4)}***` : "***";
}

/** 凭证状态快照，供面板与测试读取。 */
export interface KeyState {
	masked: string;
	cooling: boolean;
	cooldownSecondsLeft: number;
	reason?: CooldownClass;
}

export interface KeyPoolOptions {
	/** 没有 Retry-After 时的冷却秒数。 */
	cooldownSeconds?: number;
	clock?: () => number;
}

interface KeyEntry {
	key: string;
	cooldownUntil: number;
	reason?: CooldownClass;
}

/** 凭证池：去重、轮询、冷却只影响顺序，本次请求已试过的凭证跳过。 */
export class KeyPool {
	readonly size: number;
	/** 去重时被丢弃的凭证个数。 */
	readonly duplicates: number;

	private readonly entries: KeyEntry[] = [];
	private readonly cooldownSeconds: number;
	private readonly clock: () => number;
	private cursor = 0;

	constructor(keys: Iterable<string>, options: KeyPoolOptions = {}) {
		this.cooldownSeconds = options.cooldownSeconds ?? 600;
		this.clock = options.clock ?? Date.now;

		const seen = new Set<string>();
		let duplicates = 0;
		for (const raw of keys) {
			const key = raw.trim();
			if (!key) continue;
			if (seen.has(key)) {
				duplicates += 1;
				continue;
			}
			seen.add(key);
			this.entries.push({ key, cooldownUntil: 0 });
		}
		this.size = this.entries.length;
		this.duplicates = duplicates;
	}

	/** 取本次请求下一个还没试过的凭证；冷却只改变顺序，不拒绝请求。 */
	acquire(attempted: Iterable<string> = []): string {
		const tried = new Set(attempted);
		const candidates = this.entries.filter((entry) => !tried.has(entry.key));
		if (candidates.length === 0) throw new KeyPoolExhausted(this.size);

		const now = this.clock();
		for (let offset = 0; offset < this.entries.length; offset++) {
			const position = (this.cursor + offset) % this.entries.length;
			const entry = this.entries[position];
			if (!entry || tried.has(entry.key) || entry.cooldownUntil > now) continue;
			this.cursor = (position + 1) % this.entries.length;
			return entry.key;
		}

		// 全部在冷却期内，退到最早到期的一个，仍然放行。
		return candidates.reduce((left, right) => (right.cooldownUntil < left.cooldownUntil ? right : left)).key;
	}

	/** 冷却类失败或带 Retry-After 时让凭证进入冷却；cooldownSeconds 为 0 表示禁用冷却。 */
	markFailure(key: string, errorClass: ErrorClass, retryAfterSeconds?: number): void {
		const entry = this.require(key);
		if (this.cooldownSeconds === 0) return;
		const hasRetryAfter = retryAfterSeconds !== undefined && retryAfterSeconds > 0;
		const reason = cooldownClassFor(errorClass) ?? (hasRetryAfter ? "RETRY_AFTER" : undefined);
		if (!reason) return;
		const seconds = retryAfterSeconds !== undefined ? retryAfterSeconds : this.cooldownSeconds;
		if (seconds <= 0) return;
		entry.cooldownUntil = this.clock() + seconds * 1000;
		entry.reason = reason;
	}

	/** 池内所有凭证都在冷却中时返回最早到期时间（毫秒时间戳），否则返回 undefined。 */
	allCoolingUntil(): number | undefined {
		if (this.entries.length === 0) return undefined;
		const now = this.clock();
		let earliest = Number.POSITIVE_INFINITY;
		for (const entry of this.entries) {
			if (entry.cooldownUntil <= now) return undefined;
			if (entry.cooldownUntil < earliest) earliest = entry.cooldownUntil;
		}
		return Number.isFinite(earliest) ? earliest : undefined;
	}

	/** 成功后立即清除冷却。 */
	markSuccess(key: string): void {
		const entry = this.require(key);
		entry.cooldownUntil = 0;
		entry.reason = undefined;
	}

	/** 当前池内凭证状态；凭证值已打码。 */
	snapshot(): KeyState[] {
		const now = this.clock();
		return this.entries.map((entry) => {
			const cooling = entry.cooldownUntil > now;
			return {
				masked: maskKey(entry.key),
				cooling,
				cooldownSecondsLeft: cooling ? Math.round((entry.cooldownUntil - now) / 1000) : 0,
				reason: cooling ? entry.reason : undefined,
			};
		});
	}

	private require(key: string): KeyEntry {
		const entry = this.entries.find((item) => item.key === key);
		if (!entry) throw new Error(`凭证不在池内：${maskKey(key)}`);
		return entry;
	}
}
