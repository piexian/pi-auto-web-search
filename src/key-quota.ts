import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { maskKey } from "./key-pool.ts";
import type { PresetId } from "./presets.ts";
import { resolveSecret } from "./secrets.ts";

/** 单密钥调用限额配置。 */
export interface KeyQuotaConfig {
	/** 每个周期内允许的最大调用次数（正整数）。 */
	limit: number;
	/** 周期：自然周期 day / week / month / year，或固定时长如 24h / 7d / 30d / 2w。 */
	period: string;
}

export type CalendarPeriod = "day" | "week" | "month" | "year";

export type ParsedQuotaPeriod =
	| { kind: "calendar"; unit: CalendarPeriod; canonical: CalendarPeriod }
	| { kind: "duration"; amount: number; unit: "h" | "d" | "w"; durationMs: number; canonical: string };

const CALENDAR_PERIODS: ReadonlySet<string> = new Set<CalendarPeriod>(["day", "week", "month", "year"]);

const DURATION_PATTERN = /^([1-9]\d*)(h|d|w)$/;

const UNIT_MS: Readonly<Record<"h" | "d" | "w", number>> = {
	h: 60 * 60 * 1000,
	d: 24 * 60 * 60 * 1000,
	w: 7 * 24 * 60 * 60 * 1000,
};

/** 固定时长上限（10 年），避免异常大数导致时间戳溢出。 */
const MAX_DURATION_MS = 3650 * 24 * 60 * 60 * 1000;

/** 解析并规范化限额周期；非法值返回 undefined。 */
export function parseQuotaPeriod(raw: string): ParsedQuotaPeriod | undefined {
	const text = raw.trim().toLowerCase();
	if (!text) return undefined;
	if (CALENDAR_PERIODS.has(text)) {
		const unit = text as CalendarPeriod;
		return { kind: "calendar", unit, canonical: unit };
	}
	const match = DURATION_PATTERN.exec(text);
	if (!match) return undefined;
	const amount = Number(match[1]);
	const unit = match[2] as "h" | "d" | "w";
	if (!Number.isSafeInteger(amount) || amount < 1) return undefined;
	const durationMs = amount * UNIT_MS[unit];
	if (!Number.isFinite(durationMs) || durationMs > MAX_DURATION_MS) return undefined;
	return { kind: "duration", amount, unit, durationMs, canonical: `${amount}${unit}` };
}

/** 将规范化后的周期翻译为简短中文标签。 */
export function formatQuotaPeriod(period: string): string {
	const parsed = parseQuotaPeriod(period);
	if (!parsed) return period;
	if (parsed.kind === "calendar") {
		switch (parsed.unit) {
			case "day":
				return "自然日";
			case "week":
				return "自然周";
			case "month":
				return "自然月";
			case "year":
				return "自然年";
		}
	}
	switch (parsed.unit) {
		case "h":
			return `${parsed.amount}小时`;
		case "d":
			return `${parsed.amount}天`;
		case "w":
			return `${parsed.amount}周`;
	}
}

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** 格式化本地重置时间，供错误提示与设置面板展示。 */
export function formatResetTime(timestamp: number): string {
	const date = new Date(timestamp);
	return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export interface QuotaWindow {
	windowKey: string;
	windowStart: number;
	windowEnd: number;
}

/** 计算给定时间点对应的自然周期窗口（按本地时区 00:00 对齐）。 */
export function calendarWindow(unit: CalendarPeriod, now: number): QuotaWindow {
	const date = new Date(now);
	const year = date.getFullYear();
	const month = date.getMonth();
	const day = date.getDate();

	if (unit === "day") {
		const start = new Date(year, month, day, 0, 0, 0, 0);
		const end = new Date(year, month, day + 1, 0, 0, 0, 0);
		return {
			windowKey: `day:${year}-${pad2(month + 1)}-${pad2(day)}`,
			windowStart: start.getTime(),
			windowEnd: end.getTime(),
		};
	}

	if (unit === "week") {
		// 周一 00:00 作为自然周起点。
		const offset = (date.getDay() + 6) % 7;
		const start = new Date(year, month, day - offset, 0, 0, 0, 0);
		const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 7, 0, 0, 0, 0);
		return {
			windowKey: `week:${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`,
			windowStart: start.getTime(),
			windowEnd: end.getTime(),
		};
	}

	if (unit === "month") {
		const start = new Date(year, month, 1, 0, 0, 0, 0);
		const end = new Date(year, month + 1, 1, 0, 0, 0, 0);
		return {
			windowKey: `month:${year}-${pad2(month + 1)}`,
			windowStart: start.getTime(),
			windowEnd: end.getTime(),
		};
	}

	const start = new Date(year, 0, 1, 0, 0, 0, 0);
	const end = new Date(year + 1, 0, 1, 0, 0, 0, 0);
	return {
		windowKey: `year:${year}`,
		windowStart: start.getTime(),
		windowEnd: end.getTime(),
	};
}

/** 密钥指纹：只落盘 SHA-256 哈希，不在用量文件里保存明文密钥。 */
export function keyFingerprint(presetId: PresetId, resolvedKey: string): string {
	return createHash("sha256").update(`${presetId}\u0000${resolvedKey}`).digest("hex");
}

interface StoredKeyUsage {
	preset: PresetId;
	masked: string;
	period: string;
	windowKey: string;
	windowStart: number;
	windowEnd: number;
	count: number;
	updatedAt: number;
}

interface StoredUsageFile {
	version: 1;
	keys: Record<string, StoredKeyUsage>;
}

/** 单密钥在当前周期的用量快照。 */
export interface KeyUsageSnapshot {
	masked: string;
	used: number;
	inFlight: number;
	limit: number;
	remaining: number;
	exhausted: boolean;
	period: string;
	windowStart?: number;
	windowEnd?: number;
}

/** 单次请求的配额预占句柄；发送成功或超时后提交，未计费失败或取消时释放。 */
export interface QuotaReservation {
	commit(): void;
	release(): void;
}

export interface UsageStoreOptions {
	/** 用量落盘路径；省略时仅在内存中保存，便于单测隔离。 */
	filePath?: string;
	clock?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyUsageFile(): StoredUsageFile {
	return { version: 1, keys: {} };
}

function parseStoredEntry(value: unknown): StoredKeyUsage | undefined {
	if (!isRecord(value)) return undefined;
	if (
		typeof value.preset !== "string"
		|| typeof value.masked !== "string"
		|| typeof value.period !== "string"
		|| typeof value.windowKey !== "string"
		|| typeof value.windowStart !== "number"
		|| typeof value.windowEnd !== "number"
		|| typeof value.count !== "number"
		|| typeof value.updatedAt !== "number"
	) {
		return undefined;
	}
	if (!Number.isInteger(value.count) || value.count < 0) return undefined;
	return {
		preset: value.preset as PresetId,
		masked: value.masked,
		period: value.period,
		windowKey: value.windowKey,
		windowStart: value.windowStart,
		windowEnd: value.windowEnd,
		count: value.count,
		updatedAt: value.updatedAt,
	};
}

function fileSignature(path: string): string {
	try {
		const stats = statSync(path);
		return `${stats.ino}:${stats.mtimeMs}:${stats.size}`;
	} catch {
		return "missing";
	}
}

/** 按密钥统计与硬拦截调用次数，支持自然周期与自定义固定周期轮转。 */
export class UsageStore {
	readonly filePath?: string;
	private readonly clock: () => number;
	private readonly inFlight = new Map<string, number>();
	private memory: StoredUsageFile = emptyUsageFile();
	private cache?: { signature: string; data: StoredUsageFile };

	constructor(options: UsageStoreOptions = {}) {
		this.filePath = options.filePath;
		this.clock = options.clock ?? Date.now;
	}

	/** 同步检查并预占 1 次配额；已达上限时返回 undefined，阻止超额请求发出。 */
	tryReserve(presetId: PresetId, resolvedKey: string, quota: KeyQuotaConfig): QuotaReservation | undefined {
		const parsed = this.requirePeriod(quota.period);
		const fp = keyFingerprint(presetId, resolvedKey);
		const now = this.clock();
		const data = this.readFile();
		const active = this.resolveActive(data.keys[fp], parsed, now);
		const inflight = this.inFlight.get(fp) ?? 0;

		if (active.count + inflight >= quota.limit) return undefined;

		this.inFlight.set(fp, inflight + 1);
		let settled = false;

		const decrementInFlight = (): void => {
			const next = (this.inFlight.get(fp) ?? 1) - 1;
			if (next > 0) this.inFlight.set(fp, next);
			else this.inFlight.delete(fp);
		};

		return {
			commit: () => {
				if (settled) return;
				settled = true;
				try {
					this.mutateEntry(fp, presetId, resolvedKey, parsed, (current) => current + 1);
				} finally {
					decrementInFlight();
				}
			},
			release: () => {
				if (settled) return;
				settled = true;
				decrementInFlight();
			},
		};
	}

	/** 手动校准或清零某把密钥在当前周期的已用次数。 */
	setUsage(presetId: PresetId, resolvedKey: string, quota: KeyQuotaConfig, count: number): KeyUsageSnapshot {
		if (!Number.isInteger(count) || count < 0) {
			throw new Error("已用次数必须是不小于 0 的整数");
		}
		const parsed = this.requirePeriod(quota.period);
		const fp = keyFingerprint(presetId, resolvedKey);
		this.mutateEntry(fp, presetId, resolvedKey, parsed, () => count);
		return this.snapshotOne(presetId, resolvedKey, quota);
	}

	/** 读取单把密钥在当前周期的用量快照。 */
	snapshotOne(presetId: PresetId, resolvedKey: string, quota: KeyQuotaConfig): KeyUsageSnapshot {
		return this.snapshot(presetId, [resolvedKey], quota)[0]!;
	}

	/** 读取一组已解析密钥在当前周期的用量快照。 */
	snapshot(presetId: PresetId, resolvedKeys: readonly string[], quota: KeyQuotaConfig): KeyUsageSnapshot[] {
		const parsed = this.requirePeriod(quota.period);
		const now = this.clock();
		const data = this.readFile();
		return resolvedKeys.map((key) => {
			const fp = keyFingerprint(presetId, key);
			const active = this.resolveActive(data.keys[fp], parsed, now);
			const inflight = this.inFlight.get(fp) ?? 0;
			const used = active.count;
			const remaining = Math.max(0, quota.limit - used - inflight);
			return {
				masked: maskKey(key),
				used,
				inFlight: inflight,
				limit: quota.limit,
				remaining,
				exhausted: used + inflight >= quota.limit,
				period: parsed.canonical,
				windowStart: active.windowStart,
				windowEnd: active.windowEnd,
			};
		});
	}

	/** 实例下所有密钥都达限额时的错误说明，附带周期与最早重置时间。 */
	exhaustedMessage(
		instanceId: string,
		presetId: PresetId,
		resolvedKeys: readonly string[],
		quota: KeyQuotaConfig,
	): string {
		const unique = [...new Set(resolvedKeys)];
		const items = this.snapshot(presetId, unique, quota);
		const periodLabel = formatQuotaPeriod(quota.period);
		const totalUsed = items.reduce((sum, item) => sum + item.used, 0);
		const totalInFlight = items.reduce((sum, item) => sum + item.inFlight, 0);
		const totalLimit = items.length * quota.limit;
		const resets = items.map((item) => item.windowEnd).filter((value): value is number => value !== undefined);
		const earliest = resets.length > 0 ? Math.min(...resets) : undefined;
		const inflightHint = totalInFlight > 0 ? `，含 ${totalInFlight} 个进行中请求` : "";
		const resetHint = earliest === undefined ? "" : `，最早 ${formatResetTime(earliest)} 重置`;
		return `实例 ${instanceId} 所有凭证均已达到本地调用限额（${totalUsed}/${totalLimit}${inflightHint}，单密钥 ${quota.limit} 次/${periodLabel}${resetHint}）`;
	}

	private requirePeriod(period: string): ParsedQuotaPeriod {
		const parsed = parseQuotaPeriod(period);
		if (!parsed) throw new Error(`不支持的限额周期：${period}`);
		return parsed;
	}

	private resolveActive(
		entry: StoredKeyUsage | undefined,
		parsed: ParsedQuotaPeriod,
		now: number,
	): { count: number; windowKey?: string; windowStart?: number; windowEnd?: number } {
		if (parsed.kind === "calendar") {
			const window = calendarWindow(parsed.unit, now);
			if (entry && entry.period === parsed.canonical && entry.windowKey === window.windowKey) {
				return { count: entry.count, ...window };
			}
			return { count: 0, ...window };
		}

		if (entry && entry.period === parsed.canonical && now >= entry.windowStart && now < entry.windowEnd) {
			return {
				count: entry.count,
				windowKey: entry.windowKey,
				windowStart: entry.windowStart,
				windowEnd: entry.windowEnd,
			};
		}
		return { count: 0 };
	}

	private mutateEntry(
		fp: string,
		presetId: PresetId,
		resolvedKey: string,
		parsed: ParsedQuotaPeriod,
		updater: (current: number) => number,
	): void {
		const now = this.clock();
		const data = this.readFile(true);
		const active = this.resolveActive(data.keys[fp], parsed, now);
		const nextCount = updater(active.count);

		if (nextCount <= 0) {
			delete data.keys[fp];
		} else {
			let windowStart = active.windowStart;
			let windowEnd = active.windowEnd;
			let windowKey = active.windowKey;
			if (parsed.kind === "duration" && (windowStart === undefined || windowEnd === undefined || !windowKey)) {
				windowStart = now;
				windowEnd = now + parsed.durationMs;
				windowKey = `${parsed.canonical}:${windowStart}`;
			}
			data.keys[fp] = {
				preset: presetId,
				masked: maskKey(resolvedKey),
				period: parsed.canonical,
				windowKey: windowKey!,
				windowStart: windowStart!,
				windowEnd: windowEnd!,
				count: nextCount,
				updatedAt: now,
			};
		}

		this.writeFile(data);
	}

	private readFile(force = false): StoredUsageFile {
		if (!this.filePath) {
			return { version: 1, keys: { ...this.memory.keys } };
		}

		const sig = fileSignature(this.filePath);
		if (!force && this.cache?.signature === sig) {
			return this.cache.data;
		}
		if (sig === "missing" || !existsSync(this.filePath)) {
			const empty = emptyUsageFile();
			this.cache = { signature: "missing", data: empty };
			return empty;
		}

		const text = readFileSync(this.filePath, "utf8");
		if (!text.trim()) {
			const empty = emptyUsageFile();
			this.cache = { signature: sig, data: empty };
			return empty;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new Error(`用量记录文件无法解析：${this.filePath}`);
		}
		if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.keys)) {
			throw new Error(`用量记录文件格式无效：${this.filePath}`);
		}

		const keys: Record<string, StoredKeyUsage> = {};
		for (const [fp, rawEntry] of Object.entries(parsed.keys)) {
			const entry = parseStoredEntry(rawEntry);
			if (!entry) throw new Error(`用量记录文件包含损坏条目（${fp.slice(0, 8)}）：${this.filePath}`);
			keys[fp] = entry;
		}

		const data: StoredUsageFile = { version: 1, keys };
		this.cache = { signature: sig, data };
		return data;
	}

	private writeFile(data: StoredUsageFile): void {
		if (!this.filePath) {
			this.memory = { version: 1, keys: { ...data.keys } };
			return;
		}

		mkdirSync(dirname(this.filePath), { recursive: true });
		const temp = `${this.filePath}.${randomUUID()}.tmp`;
		const content = `${JSON.stringify(data, null, 2)}\n`;
		const fd = openSync(temp, "wx", 0o600);
		try {
			try {
				writeFileSync(fd, content, "utf8");
			} finally {
				closeSync(fd);
			}
			renameSync(temp, this.filePath);
			this.cache = { signature: fileSignature(this.filePath), data };
		} finally {
			if (existsSync(temp)) unlinkSync(temp);
		}
	}
}

/** 格式化实例的限额与当前用量摘要，供设置面板与 /search status 复用；用量文件损坏时不阻断面板打开。 */
export function formatInstanceQuotaSummary(
	usage: UsageStore | undefined,
	instance: { preset: { id: PresetId }; mode: string; keys: readonly string[]; keyQuota?: KeyQuotaConfig },
	env: NodeJS.ProcessEnv,
): string | undefined {
	const quota = instance.keyQuota;
	if (!quota) return undefined;
	const periodLabel = formatQuotaPeriod(quota.period);
	const rawKeys = instance.mode === "pool" ? instance.keys.slice(0, 1) : instance.keys;
	const resolved = [
		...new Set(
			rawKeys
				.map((key) => resolveSecret(key, env))
				.filter((key): key is string => key !== undefined && key !== ""),
		),
	];
	if (!usage || resolved.length === 0) {
		return `限额 ${quota.limit}/${periodLabel}`;
	}
	try {
		const items = usage.snapshot(instance.preset.id, resolved, quota);
		if (items.length === 1) {
			const item = items[0]!;
			return item.exhausted
				? `额度已满 ${item.used}/${item.limit}（${periodLabel}）`
				: `额度 ${item.used}/${item.limit}（${periodLabel}）`;
		}
		const totalUsed = items.reduce((sum, item) => sum + item.used, 0);
		const totalLimit = items.length * quota.limit;
		const fullCount = items.filter((item) => item.exhausted).length;
		if (fullCount === items.length) {
			return `额度已满 ${totalUsed}/${totalLimit}（${periodLabel}）`;
		}
		if (fullCount > 0) {
			return `额度 ${totalUsed}/${totalLimit}（${periodLabel}，${fullCount}/${items.length} 组已满）`;
		}
		return `额度 ${totalUsed}/${totalLimit}（${periodLabel}）`;
	} catch {
		return `额度异常（${quota.limit}/${periodLabel}）`;
	}
}
