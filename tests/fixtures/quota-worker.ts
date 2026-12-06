import { DatabaseSync } from "node:sqlite";
import { resolveConfig } from "../../src/config.ts";
import { HttpClient, ProviderError } from "../../src/http.ts";
import { QuotaStorageError, UsageStore, type QuotaReservation } from "../../src/key-quota.ts";
import { SearchService } from "../../src/search-service.ts";

type Command = {
	action: "call" | "reserve" | "commit" | "release" | "snapshot" | "calibrate" | "lock";
	key?: string;
	limit?: number;
	period?: string;
	now?: number;
	count?: number;
	base?: string;
	operation?: "search" | "fetch" | "map";
	fallback?: boolean;
};

const path = process.argv[2]!;
let now = Date.now();
const store = new UsageStore({ filePath: path, clock: () => now });
let reservation: QuotaReservation | undefined;
let lock: DatabaseSync | undefined;
const controller = new AbortController();

async function run(command: Command) {
	const { action, key = "synthetic-shared-key", limit = 1, period = "month" } = command;
	now = command.now ?? Date.now();
	const quota = { limit, period };
	switch (action) {
		case "reserve":
			reservation = store.tryReserve("tavily", key, quota);
			return Boolean(reservation);
		case "commit": reservation!.commit(); return true;
		case "release": reservation!.release(); return true;
		case "snapshot": return store.snapshotOne("tavily", key, quota);
		case "calibrate": return store.setUsage("tavily", key, quota, command.count!);
		case "lock":
			lock = new DatabaseSync(`${path}.lock.sqlite`);
			lock.exec("BEGIN IMMEDIATE");
			return true;
		case "call": {
			if (!command.base?.startsWith("http://127.0.0.1:")) throw new Error("测试端点必须是本机 HTTP 服务");
			const instances = [{ id: "metered", preset: "tavily", baseUrl: `${command.base}/first`, keys: [key], keyQuota: quota }];
			const extra = command.fallback ? [{ id: "backup", preset: "tavily", baseUrl: `${command.base}/next`, keys: ["test-backup"] }] : [];
			const chain = [...instances, ...extra].map(({ id }) => id);
			const config = resolveConfig({ instances: [...instances, ...extra], defaultChain: chain, fetchChain: chain,
				failover: { on: ["invalidRequest", "network", "server", "quota"], stopOn: ["aborted", "timeout"] } }, {});
			const service = new SearchService(config, new HttpClient(config, { usage: store, env: {} }));
			const signal = controller.signal;
			const url = "https://example.com/";
			const result = command.operation === "fetch" ? await service.extract({ url, signal })
				: command.operation === "map" ? await service.map({ url, signal }) : await service.search({ query: "page", signal });
			return result.instance;
		}
	}
}

process.on("message", async (command: Command | "abort") => {
	if (command === "abort") { controller.abort(); return; }
	try {
		process.send!({ ok: true, value: await run(command) });
	} catch (error) {
		process.send!({ ok: false, error: error instanceof Error ? error.message : String(error),
			code: error instanceof ProviderError ? error.code : undefined,
			storage: error instanceof ProviderError ? error.quotaStorageError?.operation : error instanceof QuotaStorageError ? error.operation : undefined,
			attempts: error instanceof ProviderError ? error.attempts : [], unattempted: error instanceof ProviderError ? error.unattempted : [] });
	}
});
process.send!({ ok: true, value: "ready" });
