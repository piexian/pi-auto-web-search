import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";

const activeLocks = new Map<string, number>();
const LOCK_BUSY_TIMEOUT_MS = 10_000;

export function oauthLockTarget(configPath: string): string {
	return join(dirname(configPath), "search-oauth");
}

function lockError(label: string, path: string, error: unknown): Error {
	const detail = error instanceof Error ? error.message : String(error);
	return new Error(`${label}获取失败（${path}）：${detail}`);
}

function withSqliteLock<T>(
	path: string,
	action: () => T,
	label: string,
	missingMessage: string,
): T {
	const active = activeLocks.get(path);
	if (active !== undefined) {
		activeLocks.set(path, active + 1);
		try {
			return action();
		} finally {
			const current = activeLocks.get(path) ?? 1;
			if (current === 1) activeLocks.delete(path);
			else activeLocks.set(path, current - 1);
		}
	}

	try {
		closeSync(openSync(path, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw lockError(label, path, error);
		try {
			const lock = lstatSync(path);
			if (!lock.isFile() || (process.platform !== "win32" && (lock.mode & 0o077) !== 0)) {
				throw new Error(`${label}必须是私有普通文件（${path}）`);
			}
		} catch (lockErrorValue) {
			if (lockErrorValue instanceof Error && lockErrorValue.message.startsWith(label)) throw lockErrorValue;
			throw lockError(label, path, lockErrorValue);
		}
	}

	const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
	if (!sqlite) throw new Error(`${missingMessage}（锁：${path}）`);
	const db = (() => {
		try {
			return new sqlite.DatabaseSync(path);
		} catch (error) {
			throw lockError(label, path, error);
		}
	})();
	try {
		try {
			db.exec(`PRAGMA busy_timeout = ${LOCK_BUSY_TIMEOUT_MS}; BEGIN IMMEDIATE`);
		} catch (error) {
			throw lockError(label, path, error);
		}
		activeLocks.set(path, 1);
		try {
			return action();
		} finally {
			activeLocks.delete(path);
		}
	} finally {
		db.close();
	}
}

/** 在目标路径旁的私有 SQLite 文件中持有短写锁。 */
export function withSiblingSqliteLock<T>(targetPath: string, action: () => T): T {
	mkdirSync(dirname(targetPath), { recursive: true, mode: 0o700 });
	return withSqliteLock(
		`${targetPath}.lock.sqlite`,
		action,
		"配置锁",
		"配置写入需要 Node 内置的 node:sqlite",
	);
}

/** 所有进程在同一个短事务内检查和更新 OAuth 文件，网络请求不持锁。 */
export function withOAuthLock<T>(dir: string, action: () => T, lockTarget: string = dir): T {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const info = lstatSync(dir);
	if (!info.isDirectory()) throw new Error("OAuth 令牌目录必须是普通目录");
	if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
	mkdirSync(dirname(lockTarget), { recursive: true, mode: 0o700 });

	return withSqliteLock(`${lockTarget}.lock.sqlite`, action, "OAuth 锁", "OAuth 凭据写入需要 Node 内置的 node:sqlite");
}
