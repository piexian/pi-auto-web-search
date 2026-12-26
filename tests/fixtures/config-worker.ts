import { existsSync, writeFileSync } from "node:fs";
import { ConfigStore } from "../../src/config.ts";

const [configPath, field, value, startedPath, mutatedPath, releasePath, donePath] = process.argv.slice(2);

if (!configPath || !field || !value || !startedPath || !mutatedPath || !releasePath || !donePath) {
	throw new Error("配置锁测试子进程参数不完整");
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
const signal = (path: string) => writeFileSync(path, "done", "utf8");

try {
	signal(startedPath);
	new ConfigStore(configPath).update((file) => {
		signal(mutatedPath);
		while (!existsSync(releasePath)) Atomics.wait(sleeper, 0, 0, 10);
		const limits = (file.limits ?? {}) as Record<string, unknown>;
		file.limits = limits;
		limits[field] = Number(value);
	});
	signal(donePath);
} catch (error) {
	process.stderr.write(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exitCode = 1;
}
