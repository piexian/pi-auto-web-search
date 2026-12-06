import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { saveInstanceOAuthToken } from "../src/cloudflare-oauth.ts";
import { instanceRows } from "../src/settings-ui.ts";
import { createFetchTool, createMapTool, createSearchCommand, createSearchTool, SearchRuntime, statusText } from "../src/tools.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const url = "https://example.com/";
const ctx = {} as ExtensionToolContext;

function runtimeFor(t: TestContext, instances: Record<string, unknown>[], order: string[]) {
	const dir = mkdtempSync(join(tmpdir(), "pi-cf-readiness-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const configPath = join(dir, "search.json");
	writeFileSync(configPath, JSON.stringify({ instances, defaultChain: order, fetchChain: order, failover: { maxAttempts: 8 } }));
	return new SearchRuntime({ configPath, env: {} });
}

async function connectionTest(runtime: SearchRuntime, id: string): Promise<string> {
	let text = "";
	const commandCtx = { ui: { notify: (message: string) => { text = message; } } } as ExtensionCommandContext;
	await createSearchCommand(runtime).handler(`test ${id}`, commandCtx);
	return text;
}

test("无账号的 Cloudflare 网关按实际搜索和抓取端点决定状态与路由", async (t) => {
	const paths = { search: "/private/find", markdown: "/private/md", content: "/private/html", json: "/private/json", links: "/private/links" };
	const endpoint = { search: paths.search, markdown: paths.markdown, text: paths.markdown, html: paths.content, json: paths.json, links: paths.links };
	const operations = ["search", "markdown", "text", "html", "json", "links"] as const;
	const cases: { label: string; paths: Record<string, string>; available: readonly (typeof operations)[number][] }[] = [
		{ label: "默认端点", paths: {}, available: [] },
		{ label: "只覆盖未接入的 crawl", paths: { crawl: "/private/crawl" }, available: [] },
		{ label: "只有搜索", paths: { search: paths.search }, available: ["search"] },
		{ label: "搜索和 JSON", paths: { search: paths.search, json: paths.json }, available: ["search", "json"] },
		{ label: "部分抓取格式", paths: { markdown: paths.markdown, links: paths.links, content: "/private/{accountId}/html" }, available: ["markdown", "text", "links"] },
		{ label: "所有已接入端点都无需账号", paths, available: operations },
	];
	for (const item of cases) {
		await t.test(item.label, async (t) => {
			const server = await startMockServer((request, response) => {
				if (request.path.startsWith("/fallback/")) {
					return sendJson(response, 200, { success: true, data: { web: [], markdown: "page", html: "<p>page</p>", json: "page", links: [] } });
				}
				const result = request.path === paths.search ? { items: [] } : request.path === paths.links ? [] : "page";
				sendJson(response, 200, { success: true, result });
			});
			t.after(() => server.close());
			const runtime = runtimeFor(t, [
				{ id: "private-cf", preset: "cloudflare", mode: "proxy", baseUrl: server.base, keys: ["gateway-key"], accountId: "${PRIVATE_ACCOUNT}", paths: item.paths },
				{ id: "fallback", preset: "firecrawl", baseUrl: `${server.base}/fallback`, keys: ["local-key"] },
			], ["private-cf", "fallback"]);
			const { config, service } = runtime.snapshot();
			const label = item.available.length === 0 ? "未配置" : item.available.length === operations.length ? "已配置" : "部分可用";
			assert.ok(instanceRows(runtime, config, service)[0]?.label.includes(label));
			assert.match(statusText(runtime), new RegExp(`private-cf +cloudflare · proxy · ${label}`));
			assert.equal(config.searchChain.includes("private-cf"), item.available.includes("search"));
			assert.equal(config.fetchChain.includes("private-cf"), item.available.some((op) => op !== "search"));

			const search = createSearchTool(runtime);
			const fetch = createFetchTool(runtime);
			for (const op of operations) {
				const args = op === "json" ? { url, schema: { type: "string" } } : { url };
				const run = (route: { provider?: "cloudflare" }) => op === "search"
					? search.execute("id", { query: "page", ...route }, undefined, undefined, ctx)
					: fetch.execute("id", { ...args, format: op, ...route }, undefined, undefined, ctx);
				const available = item.available.includes(op);
				const before = server.requests.length;
				if (!available) {
					const pinned = await run({ provider: "cloudflare" });
					assert.equal(pinned.isError, true);
					assert.deepEqual((pinned.structuredContent as { attempts: unknown[] }).attempts, []);
					assert.doesNotMatch(JSON.stringify([pinned.content, pinned.structuredContent]), /private|PRIVATE_ACCOUNT|accountId/);
					const exact = op === "search" ? service.search({ query: "page", instance: "private-cf" })
						: service.extract({ ...args, format: op, instance: "private-cf" });
					await assert.rejects(exact, /缺少 accountId/);
					assert.equal(server.requests.length, before);
				}
				const result = await run({});
				assert.ok(!result.isError, `${item.label}/${op}`);
				assert.equal(result.details.instance, available ? "private-cf" : "fallback");
				assert.equal(result.details.degraded, false);
				assert.doesNotMatch(JSON.stringify([result.content, result.structuredContent]), /PRIVATE_ACCOUNT|private-cf|\/private\//);
				assert.equal(runtime.lastFailure("private-cf"), undefined);
				const expectedPath = available ? endpoint[op] : op === "search" ? "/fallback/v2/search" : "/fallback/v2/scrape";
				assert.deepEqual(server.requests.slice(before).map(({ path }) => path), [expectedPath]);
			}
			if (!item.available.includes("markdown")) {
				const before = server.requests.length;
				assert.match(await connectionTest(runtime, "private-cf"), /缺少 accountId/);
				assert.equal(server.requests.length, before);
			}
		});
	}
});

test("旧授权只交给明确选择的实例，各账号独立发请求且测试连接不回填", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { success: true, result: "page" }));
	t.after(() => server.close());
	const base = { preset: "cloudflare", baseUrl: server.base };
	const runtime = runtimeFor(t, [
		{ ...base, id: "oauth", keys: [] },
		{ ...base, id: "explicit", keys: [], accountId: "acct-explicit" },
		{ ...base, id: "bound", accountId: "${BOUND_ACCOUNT}", paths: { content: "/gateway/html" } },
		{ ...base, id: "static", keys: ["local-key"] },
		{ ...base, id: "proxy", mode: "proxy", keys: ["local-key"] },
	], ["oauth", "explicit", "bound", "static", "proxy"]);
	writeFileSync(runtime.legacyTokenPath, JSON.stringify({ access_token: "local-oauth", expires_at: Math.floor(Date.now() / 1000) + 3600, account_id: "acct-token" }));
	const original = readFileSync(runtime.configPath, "utf8");
	const mtime = statSync(runtime.configPath, { bigint: true }).mtimeNs;
	assert.match(statusText(runtime), /migrate cloudflare/);
	assert.equal(existsSync(runtime.legacyTokenPath), true);
	let notice = "";
	const commandCtx = { ui: { notify: (message: string) => { notice = message; } } } as ExtensionCommandContext;
	await createSearchCommand(runtime).handler("migrate cloudflare oauth", commandCtx);
	assert.match(notice, /已迁移到 oauth/);
	assert.equal(existsSync(runtime.legacyTokenPath), false);
	assert.deepEqual(readdirSync(runtime.oauthDir), ["oauth+acct-token.json"]);
	for (const id of ["explicit", "bound"]) {
		saveInstanceOAuthToken(runtime.oauthDir, id, { access_token: id, refresh_token: "", expires_at: 4e9, scopes: [], account_id: "acct-another" });
	}
	const { config } = runtime.snapshot();
	assert.deepEqual(config.fetchChain, ["oauth", "explicit", "bound"]);
	for (const id of ["static", "proxy", "bound"]) assert.match(await connectionTest(runtime, id), /缺少 accountId/);
	assert.equal(server.requests.length, 0);
	for (const id of ["oauth", "explicit"]) assert.match(await connectionTest(runtime, id), /连接正常/);
	assert.deepEqual(server.requests.map(({ path }) => path), [
		"/v4/accounts/acct-token/browser-rendering/markdown", "/v4/accounts/acct-explicit/browser-rendering/markdown",
	]);
	assert.deepEqual(server.requests.map(request => request.headers.authorization), ["Bearer local-oauth", "Bearer explicit"]);
	assert.equal(config.instances.find((instance) => instance.id === "bound")?.accountId, undefined);
	const html = await runtime.snapshot().service.extract({ instance: "bound", url, format: "html" });
	assert.equal(html.content, "page");
	assert.equal(server.requests.at(-1)?.path, "/gateway/html");
	runtime.env.BOUND_ACCOUNT = "acct-restored";
	runtime.reload();
	assert.match(await connectionTest(runtime, "bound"), /连接正常/);
	assert.equal(server.requests.at(-1)?.path, "/v4/accounts/acct-restored/browser-rendering/markdown");
	assert.equal(server.requests.at(-1)?.headers.authorization, "Bearer bound");
	assert.equal(readFileSync(runtime.configPath, "utf8"), original);
	assert.equal(statSync(runtime.configPath, { bigint: true }).mtimeNs, mtime);
});

test("手工绑定保持原值，自动绑定退出后可切号，旧服务不向旧账号发请求", async (t) => {
	const server = await startMockServer((req, res) => {
		if (req.path === "/token") {
			const account = new URLSearchParams(req.body).get("code");
			return sendJson(res, 200, { access_token: `token-${account}`, refresh_token: `refresh-${account}`, token_type: "bearer", expires_in: 3600 });
		}
		if (req.path === "/accounts") return sendJson(res, 200, { result: [{ id: req.headers.authorization?.slice("Bearer token-".length) }] });
		sendJson(res, 200, req.path === "/revoke" ? {} : { success: true, result: "page" });
	});
	t.after(() => server.close());
	const base = { preset: "cloudflare", baseUrl: server.base };
	const initial = runtimeFor(t, [{ ...base, id: "manual", accountId: "A" }, { ...base, id: "auto" }], ["auto", "manual"]);
	initial.store.update(file => { file.cloudflareOAuth = { tokenUrl: `${server.base}/token` }; });
	const runtime = new SearchRuntime({ configPath: initial.configPath, env: {}, oauthAccountsUrl: `${server.base}/accounts`, oauthRevokeUrl: `${server.base}/revoke` });
	const login = (id: string, account: string) => {
		const oauth = runtime.cloudflareOAuth(id);
		return oauth.completeLogin(account, oauth.beginLogin().state);
	};
	await login("manual", "A");
	await login("manual", "B");
	await login("auto", "A");
	const oldService = runtime.snapshot().service;
	await runtime.cloudflareOAuth("auto").logout();
	await login("auto", "B");
	const before = server.requests.length;
	await assert.rejects(oldService.extract({ instance: "auto", url }), /账号已切换/);
	assert.equal(server.requests.length, before);
	for (const [id, account] of [["manual", "A"], ["auto", "B"]] as const) {
		assert.match(await connectionTest(runtime, id), /连接正常/);
		assert.equal(server.requests.at(-1)?.path, `/v4/accounts/${account}/browser-rendering/markdown`);
		assert.equal(server.requests.at(-1)?.headers.authorization, "Bearer token-B");
	}
});

test("没有启用实例时退出旧版授权会撤销原凭据，显式退出旧授权不触发自动迁移", async (t) => {
	const server = await startMockServer((_req, res) => sendJson(res, 200, {}));
	t.after(() => server.close());
	for (const enabled of [false, true]) {
		const initial = runtimeFor(t, [{ id: "cf", preset: "cloudflare", enabled }], []);
		const runtime = new SearchRuntime({ configPath: initial.configPath, env: {}, oauthRevokeUrl: `${server.base}/revoke` });
		writeFileSync(runtime.legacyTokenPath, JSON.stringify({ access_token: "fixture", refresh_token: "old-grant", expires_at: 4e9 }));
		let notice = "";
		const commandCtx = { ui: { notify: (value: string) => { notice = value; } } } as ExtensionCommandContext;
		await createSearchCommand(runtime).handler(enabled ? "logout cloudflare @legacy" : "logout cloudflare", commandCtx);
		assert.match(notice, /已退出/);
		assert.equal(existsSync(runtime.legacyTokenPath), false);
		assert.deepEqual(readdirSync(runtime.oauthDir), []);
	}
	assert.deepEqual(server.requests.map(req => [req.path, new URLSearchParams(req.body).get("token")]), [
		["/revoke", "old-grant"], ["/revoke", "old-grant"],
	]);
});

test("OAuth 存储故障只影响相应实例，恢复后重新解析且不迁移给禁用实例", async (t) => {
	const server = await startMockServer((req, res) => {
		const results = req.path.endsWith("/map") ? [url] : [{ url, title: "page", content: "summary", raw_content: "page" }];
		sendJson(res, 200, { results });
	});
	t.after(() => server.close());
	const runtime = runtimeFor(t, [
		{ id: "cf", preset: "cloudflare" }, { id: "disabled", preset: "cloudflare", enabled: false },
		{ id: "fallback", preset: "tavily", keys: ["local-key"], baseUrl: server.base },
	], ["cf", "fallback"]);
	writeFileSync(runtime.legacyTokenPath, JSON.stringify({ access_token: "legacy", expires_at: 4e9, account_id: "A" }));
	writeFileSync(runtime.oauthDir, "not a directory");
	const status = statusText(runtime);
	assert.match(status, /目录读取失败/);
	assert.match(status, /旧版 OAuth 迁移失败/);
	assert.ok(existsSync(runtime.legacyTokenPath));
	const search = createSearchTool(runtime);
	const pinned = await search.execute("id", { provider: "cloudflare", query: "page" }, undefined, undefined, ctx);
	assert.equal(pinned.isError, true);
	assert.doesNotMatch(JSON.stringify([pinned.structuredContent, pinned.content]), /ENOTDIR|search-oauth|pi-cf-readiness/);
	const responses = [
		await search.execute("id", { query: "page" }, undefined, undefined, ctx),
		await createFetchTool(runtime).execute("id", { url }, undefined, undefined, ctx),
		await createMapTool(runtime).execute("id", { url }, undefined, undefined, ctx),
	];
	for (const result of responses) {
		assert.ok(!result.isError);
		assert.equal(result.details.providerUsed, "tavily");
	}
	assert.deepEqual(server.requests.map(request => request.path), ["/search", "/extract", "/map"]);
	rmSync(runtime.oauthDir);
	assert.match(statusText(runtime), /cf 已登录（accountId A）/);
	assert.deepEqual(readdirSync(runtime.oauthDir), ["cf+A.json"]);
	assert.equal(existsSync(runtime.legacyTokenPath), false);
	assert.doesNotMatch(statusText(runtime), /读取失败|迁移失败/);
});

test("合法实例名按自有键读取，一个损坏的文件不妨碍其他实例", (t) => {
	const ids = ["__proto__", "constructor", "toString", "bad"];
	const runtime = runtimeFor(t, ids.map(id => ({ id, preset: "cloudflare", accountId: "A" })), ids);
	const token = { access_token: "fixture", refresh_token: "", expires_at: 4e9, account_id: "A", scopes: [] };
	saveInstanceOAuthToken(runtime.oauthDir, "__proto__", token);
	mkdirSync(join(runtime.oauthDir, "bad.json"));
	const status = statusText(runtime);
	assert.deepEqual(runtime.snapshot().config.searchChain, ["__proto__"]);
	assert.match(status, /__proto__ 已登录/);
	assert.match(status, /constructor 未登录/);
	assert.match(status, /toString 未登录/);
	assert.match(status, /实例 bad 的凭据读取失败/);
	assert.ok(Object.hasOwn(runtime.oauthTokens(), "__proto__"));
	assert.equal(runtime.oauthTokens().constructor, undefined);
});
