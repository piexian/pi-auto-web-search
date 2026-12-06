import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	lstatSync,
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
import { isPresetId, type PresetId } from "./presets.ts";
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
	/** 总占用，包括 pending 中尚未结算的预占。 */
	count: number;
	pending?: string[];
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
		typeof value.preset !== "string" || !isPresetId(value.preset)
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
	const period = parseQuotaPeriod(value.period);
	if (!period || period.canonical !== value.period || !Number.isSafeInteger(value.count) || value.count < 0) return undefined;
	if (!Number.isSafeInteger(value.updatedAt) || !Number.isSafeInteger(value.windowStart)
		|| !Number.isSafeInteger(value.windowEnd) || value.windowEnd <= value.windowStart) return undefined;
	if (period.kind === "duration") {
		if (value.windowKey !== `${value.period}:${value.windowStart}` || value.windowEnd - value.windowStart !== period.durationMs) return undefined;
	} else if (!value.windowKey.startsWith(`${period.unit}:`)) return undefined;
	const pending = value.pending;
	if (pending !== undefined && (!Array.isArray(pending) || pending.length > value.count
		|| !pending.every((id) => typeof id === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(id))
		|| new Set(pending).size !== pending.length)) return undefined;
	return {
		preset: value.preset,
		masked: value.masked,
		period: value.period,
		windowKey: value.windowKey,
		windowStart: value.windowStart,
		windowEnd: value.windowEnd,
		count: value.count,
		...(pending === undefined ? {} : { pending }),
		updatedAt: value.updatedAt,
	};
}

type LedgerOperation = "读取" | "预占" | "结算" | "校准";

export class QuotaStorageError extends Error {
	readonly operation: LedgerOperation;

	constructor(operation: LedgerOperation, path: string, cause: unknown) {
		super(`本地配额台账${operation}失败（${path}）：${cause instanceof Error ? cause.message : String(cause)}`, { cause });
		this.name = "QuotaStorageError";
		this.operation = operation;
	}
}

/** 按密钥统计与硬拦截调用次数，支持自然周期与自定义固定周期轮转。 */
export class UsageStore {
	readonly filePath?: string;
	private readonly clock: () => number;
	private readonly memory: StoredUsageFile = emptyUsageFile();

	constructor(options: UsageStoreOptions = {}) {
		this.filePath = options.filePath;
		this.clock = options.clock ?? Date.now;
	}

	/** 同步检查并预占 1 次配额；已达上限时返回 undefined，阻止超额请求发出。 */
	tryReserve(presetId: PresetId, resolvedKey: string, quota: KeyQuotaConfig): QuotaReservation | undefined {
		const parsed = this.requirePeriod(quota.period);
		const fp = keyFingerprint(presetId, resolvedKey);
		const id = randomUUID();
		const windowKey = this.access("预占", (data) => {
			const now = this.clock();
			const entry = this.activeEntry(data.keys[fp], parsed, now) ?? this.newEntry(presetId, resolvedKey, parsed, now);
			if (entry.count >= quota.limit) return undefined;
			(entry.pending ??= []).push(id);
			entry.count++;
			entry.updatedAt = now;
			data.keys[fp] = entry;
			this.writeFile(data);
			return entry.windowKey;
		});
		if (windowKey === undefined) return undefined;

		let settled = false;
		const settle = (refund: boolean): void => {
			if (settled) return;
			this.access("结算", (data) => {
				const entry = data.keys[fp];
				if (entry?.windowKey !== windowKey || entry.period !== parsed.canonical || !entry.pending) return;
				const index = entry.pending.indexOf(id);
				if (index === -1) return;
				entry.pending.splice(index, 1);
				if (!entry.pending.length) delete entry.pending;
				if (refund) entry.count--;
				entry.updatedAt = this.clock();
				if (entry.count === 0) delete data.keys[fp];
				this.writeFile(data);
			});
			settled = true;
		};
		return { commit: () => settle(false), release: () => settle(true) };
	}

	/** 校准当前周期已确认的用量，未结算的预占仍由原请求结算。 */
	setUsage(presetId: PresetId, resolvedKey: string, quota: KeyQuotaConfig, confirmed: number): KeyUsageSnapshot {
		if (!Number.isSafeInteger(confirmed) || confirmed < 0) throw new Error("已用次数必须是不小于 0 的安全整数");
		const parsed = this.requirePeriod(quota.period);
		const fp = keyFingerprint(presetId, resolvedKey);
		return this.access("校准", (data) => {
			const now = this.clock();
			const entry = this.activeEntry(data.keys[fp], parsed, now) ?? this.newEntry(presetId, resolvedKey, parsed, now);
			const occupied = confirmed + (entry.pending?.length ?? 0);
			if (!Number.isSafeInteger(occupied)) throw new Error("已确认次数与待结算预占的总和超出安全整数范围");
			if (occupied === 0) {
				delete data.keys[fp];
			} else {
				entry.count = occupied;
				entry.updatedAt = now;
				data.keys[fp] = entry;
			}
			this.writeFile(data);
			return this.keySnapshot(data.keys[fp], resolvedKey, quota, parsed, now);
		});
	}

	/** 读取单把密钥在当前周期的用量快照。 */
	snapshotOne(presetId: PresetId, resolvedKey: string, quota: KeyQuotaConfig): KeyUsageSnapshot {
		return this.snapshot(presetId, [resolvedKey], quota)[0]!;
	}

	/** 读取一组已解析密钥在当前周期的用量快照。 */
	snapshot(presetId: PresetId, resolvedKeys: readonly string[], quota: KeyQuotaConfig): KeyUsageSnapshot[] {
		const parsed = this.requirePeriod(quota.period);
		if (!resolvedKeys.length) return [];
		return this.access("读取", (data) => {
			const now = this.clock();
			return resolvedKeys.map((key) => this.keySnapshot(data.keys[keyFingerprint(presetId, key)], key, quota, parsed, now));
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
		const inflightHint = totalInFlight > 0 ? `，含 ${totalInFlight} 笔待结算预占` : "";
		const resetHint = earliest === undefined ? "" : `，最早 ${formatResetTime(earliest)} 重置`;
		return `实例 ${instanceId} 所有凭证均已达到本地调用限额（${totalUsed + totalInFlight}/${totalLimit}${inflightHint}，单密钥 ${quota.limit} 次/${periodLabel}${resetHint}）`;
	}

	private requirePeriod(period: string): ParsedQuotaPeriod {
		const parsed = parseQuotaPeriod(period);
		if (!parsed) throw new Error(`不支持的限额周期：${period}`);
		return parsed;
	}

	private activeEntry(entry: StoredKeyUsage | undefined, period: ParsedQuotaPeriod, now: number): StoredKeyUsage | undefined {
		if (!entry || entry.period !== period.canonical) return undefined;
		return now >= entry.windowStart && now < entry.windowEnd ? entry : undefined;
	}

	private newEntry(preset: PresetId, key: string, period: ParsedQuotaPeriod, now: number): StoredKeyUsage {
		const window = period.kind === "calendar" ? calendarWindow(period.unit, now) : {
			windowKey: `${period.canonical}:${now}`, windowStart: now, windowEnd: now + period.durationMs,
		};
		return { preset, masked: maskKey(key), period: period.canonical, ...window, count: 0, updatedAt: now };
	}

	private keySnapshot(raw: StoredKeyUsage | undefined, key: string, quota: KeyQuotaConfig, period: ParsedQuotaPeriod, now: number): KeyUsageSnapshot {
		const entry = this.activeEntry(raw, period, now);
		const window = entry ?? (period.kind === "calendar" ? calendarWindow(period.unit, now) : undefined);
		const occupied = entry?.count ?? 0;
		const inFlight = entry?.pending?.length ?? 0;
		return {
			masked: maskKey(key), used: occupied - inFlight, inFlight, limit: quota.limit,
			remaining: Math.max(0, quota.limit - occupied), exhausted: occupied >= quota.limit,
			period: period.canonical, windowStart: window?.windowStart, windowEnd: window?.windowEnd,
		};
	}

	/** SQLite 只持有进程间写锁，JSON 仍是唯一台账；关闭连接会释放事务锁。 */
	private access<T>(operation: LedgerOperation, action: (data: StoredUsageFile) => T): T {
		const path = this.filePath;
		if (!path) return action(this.memory);
		const lock = `${path}.lock.sqlite`;
		try {
			if (operation === "读取" && !statSync(path, { throwIfNoEntry: false }) && !statSync(lock, { throwIfNoEntry: false })) {
				return action(emptyUsageFile());
			}
			const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
			if (!sqlite) throw new Error("持久配额需要 Node 内置的 node:sqlite");
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			try {
				closeSync(openSync(lock, "wx", 0o600));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				const info = lstatSync(lock);
				if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
					throw new Error("配额锁必须是私有普通文件");
				}
			}
			const db = new sqlite.DatabaseSync(lock);
			try {
				db.exec("PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE");
				return action(this.readFile(path, operation !== "结算"));
			} finally {
				db.close();
			}
		} catch (cause) {
			throw new QuotaStorageError(operation, path, cause);
		}
	}

	private readFile(path: string, allowMissing: boolean): StoredUsageFile {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch (error) {
			if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return emptyUsageFile();
			throw error;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new Error("用量记录文件无法解析");
		}
		if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.keys)) throw new Error("用量记录文件格式无效");
		const data = emptyUsageFile();
		for (const [fp, raw] of Object.entries(parsed.keys)) {
			const entry = parseStoredEntry(raw);
			if (!/^[\da-f]{64}$/.test(fp) || !entry) throw new Error("用量记录文件包含损坏条目");
			data.keys[fp] = entry;
		}
		return data;
	}

	private writeFile(data: StoredUsageFile): void {
		if (!this.filePath) return;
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
		const occupied = items.reduce((sum, item) => sum + item.used + item.inFlight, 0);
		const pending = items.reduce((sum, item) => sum + item.inFlight, 0);
		const totalLimit = items.length * quota.limit;
		const fullCount = items.filter((item) => item.exhausted).length;
		const label = fullCount === items.length ? "额度已满" : "额度";
		const hints = [periodLabel];
		if (pending) hints.push(`待结算 ${pending}`);
		if (fullCount > 0 && fullCount < items.length) hints.push(`${fullCount}/${items.length} 组已满`);
		return `${label} ${occupied}/${totalLimit}（${hints.join("，")}）`;
	} catch {
		return `额度异常（${quota.limit}/${periodLabel}）`;
	}
}
