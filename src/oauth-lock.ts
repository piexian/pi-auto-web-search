import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from "node:fs";

/** 所有进程在同一个短事务内检查和更新 OAuth 文件，网络请求不持锁。 */
export function withOAuthLock<T>(dir: string, action: () => T): T {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const info = lstatSync(dir);
	if (!info.isDirectory()) throw new Error("OAuth 令牌目录必须是普通目录");
	if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);

	const path = `${dir}.lock.sqlite`;
	try {
		closeSync(openSync(path, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const lock = lstatSync(path);
		if (!lock.isFile() || (process.platform !== "win32" && (lock.mode & 0o077) !== 0)) {
			throw new Error("OAuth 锁必须是私有普通文件");
		}
	}
	const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
	if (!sqlite) throw new Error("OAuth 凭据写入需要 Node 内置的 node:sqlite");
	const db = new sqlite.DatabaseSync(path);
	try {
		db.exec("PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE");
		return action();
	} finally {
		db.close();
	}
}
