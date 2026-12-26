import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { saveInstanceOAuthToken } from "../../src/cloudflare-oauth.ts";
import { ConfigStore } from "../../src/config.ts";

const [configPath, mode, field, value, startedPath, mutatedPath, releasePath, donePath] = process.argv.slice(2);

if (!configPath || !mode || !field || !value || !startedPath || !mutatedPath || !releasePath || !donePath) {
	throw new Error("配置锁测试子进程参数不完整");
}
if (mode !== "config" && mode !== "backfill" && mode !== "oauth") throw new Error(`未知配置锁测试模式：${mode}`);

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const signal = (path: string) => writeFileSync(path, "done", "utf8");
const waitForRelease = () => {
	while (!existsSync(releasePath)) Atomics.wait(sleeper, 0, 0, 10);
};

try {
	if (mode === "backfill") {
		const env = new Proxy(process.env, {
			get(target, property) {
				if (property === "WAIT") {
					signal(mutatedPath);
					waitForRelease();
				}
				return Reflect.get(target, property);
			},
		});
		signal(startedPath);
		new ConfigStore(configPath).backfillCloudflareAccountId("acct-new", env);
	} else if (mode === "oauth") {
		signal(startedPath);
		saveInstanceOAuthToken(
			field,
			"cf-main",
			{
				access_token: "at-test",
				refresh_token: "rt-test",
				expires_at: 4e9,
				scopes: [],
				account_id: "acct-test",
			},
			join(dirname(configPath), "search-oauth"),
		);
	} else {
		signal(startedPath);
		new ConfigStore(configPath).update((file) => {
			signal(mutatedPath);
			waitForRelease();
			const limits = (file.limits ?? {}) as Record<string, unknown>;
			file.limits = limits;
			limits[field] = Number(value);
		});
	}
	signal(donePath);
} catch (error) {
	process.stderr.write(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exitCode = 1;
}
