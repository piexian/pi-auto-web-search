import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import {
	CloudflareOAuth,
	OAuthError,
	STATE_TTL_MS,
	backfillAccountId,
	buildAuthorizeUrl,
	codeChallenge,
	createCodeVerifier,
	instanceIdFromTokenFile,
	instanceTokenFileName,
	isInstanceTokenFile,
	migrateLegacyOAuthToken,
	parseAuthorizationCode,
	saveInstanceOAuthToken,
} from "../src/cloudflare-oauth.ts";
import { ConfigStore, type CloudflareOAuthConfig } from "../src/config.ts";
import { barrier, sendJson, startMockServer, type MockServer, type RecordedRequest } from "./mock-server.ts";

const SCOPES = "browser-rendering.write account-settings.read offline_access";
const EPOCH = Date.parse("2026-01-01T00:00:00Z");

const TOKEN_BODY = {
	access_token: "at-1",
	refresh_token: "rt-1",
	token_type: "bearer",
	expires_in: 3600,
	scope: SCOPES,
};

const ACCOUNTS_BODY = {
	result: [
		{ id: "acct-42", name: "Main" },
	],
	success: true,
	errors: [],
};

interface Fixture {
	server: MockServer;
	dir: string;
	clock: { now: number };
	oauth: CloudflareOAuth;
	config: CloudflareOAuthConfig;
	tokenDir: string;
	tokenFile: (accountId?: string) => string;
	configPath: string;
}

type Handler = (request: RecordedRequest, response: ServerResponse) => void;

/** 起本地服务并把端点全部指向它，多实例令牌目录与配置文件放进临时目录。 */
async function setup(handler: Handler, instanceId = "cf-main"): Promise<Fixture> {
	const server = await startMockServer((request, response) => handler(request, response));
	const dir = mkdtempSync(join(tmpdir(), "pi-search-oauth-"));
	const clock = { now: EPOCH };
	const config: CloudflareOAuthConfig = {
		clientId: "client-1",
		redirectUri: `${server.base}/callback`,
		authorizeUrl: `${server.base}/oauth2/auth`,
		tokenUrl: `${server.base}/oauth2/token`,
		scopes: SCOPES,
	};
	const tokenDir = join(dir, "search-oauth");
	const configPath = join(dir, "search.json");
	const oauth = new CloudflareOAuth({
		instanceId,
		config,
		tokenDir,
		configPath,
		clock: () => clock.now,
		accountsUrl: `${server.base}/client/v4/accounts`,
		revokeUrl: `${server.base}/oauth2/revoke`,
		env: {},
	});
	return {
		server,
		dir,
		clock,
		oauth,
		config,
		tokenDir,
		tokenFile: (accountId?: string) => join(tokenDir, instanceTokenFileName(instanceId, accountId)),
		configPath,
	};
}

/** 令牌端点的表单字段；只解析不校验。 */
function formOf(request: RecordedRequest): URLSearchParams {
	return new URLSearchParams(request.body);
}

function writeToken(path: string, token: Record<string, unknown>): void {
	mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
	writeFileSync(path, JSON.stringify(token, null, 2), { mode: 0o600 });
}

async function oauthRejection(promise: Promise<unknown>): Promise<OAuthError> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof OAuthError, `预期 OAuthError，实际 ${String(error)}`);
		return error;
	}
	assert.fail("预期 OAuth 失败，但成功返回了");
}

test("远端撤销在途时重新登录，旧退出结果不删除新授权", async (t) => {
	const entered = barrier();
	const release = barrier();
	const fixture = await setup(async (req, res) => {
		if (req.path.endsWith("/revoke")) {
			entered.open();
			await release.wait;
			return sendJson(res, 200, {});
		}
		sendJson(res, 200, req.path.endsWith("/accounts") ? ACCOUNTS_BODY : TOKEN_BODY);
	});
	t.after(() => fixture.server.close());
	t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
	writeToken(fixture.tokenFile("old"), { access_token: "old", refresh_token: "old-refresh", expires_at: 4e9 });
	const logout = fixture.oauth.logout();
	await entered.wait;
	try { await fixture.oauth.completeLogin("new-code", fixture.oauth.beginLogin().state); }
	finally { release.open(); }
	assert.equal((await logout).token?.access_token, "old");
	assert.equal(fixture.oauth.loadToken()?.access_token, TOKEN_BODY.access_token);
});

test("刷新期间退出或重新登录后不再采用旧请求的结果", async (t) => {
	for (const action of ["logout", "relogin"] as const) {
		await t.test(action, async (t) => {
			const entered = barrier();
			const release = barrier();
			const fixture = await setup(async (req, res) => {
				if (formOf(req).get("grant_type") === "refresh_token") {
					entered.open();
					await release.wait;
					return sendJson(res, 200, { ...TOKEN_BODY, access_token: "refreshed" });
				}
				if (req.path.endsWith("/accounts")) return sendJson(res, 200, ACCOUNTS_BODY);
				sendJson(res, 200, req.path.endsWith("/revoke") ? {} : TOKEN_BODY);
			});
			t.after(() => fixture.server.close());
			t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
			writeToken(fixture.tokenFile("old"), { access_token: "before", refresh_token: "old-refresh", expires_at: 1, account_id: "old" });
			const refresh = fixture.oauth.accessToken();
			await entered.wait;
			try {
				if (action === "logout") await fixture.oauth.logout();
				else await fixture.oauth.completeLogin("code", fixture.oauth.beginLogin().state);
			} finally { release.open(); }
			assert.equal((await oauthRejection(refresh)).code, "credentials_changed");
			assert.equal(fixture.oauth.loadToken()?.access_token, action === "logout" ? undefined : TOKEN_BODY.access_token);
		});
	}
});

test("两个 pi 进程同时登录同一实例时只提交一个账户", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-oauth-writers-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const both = barrier();
	let arrived = 0;
	const server = await startMockServer(async (req, res) => {
		if (req.path === "/token") {
			if (++arrived === 2) both.open();
			await both.wait;
			return sendJson(res, 200, { ...TOKEN_BODY, access_token: formOf(req).get("code") });
		}
		sendJson(res, 200, { result: [{ id: req.headers.authorization?.split(" ")[1] }] });
	});
	t.after(() => server.close());
	const store = join(dir, "search-oauth");
	const worker = fileURLToPath(new URL("./fixtures/oauth-login.ts", import.meta.url));
	const run = (code: string) => promisify(execFile)(process.execPath, [
		worker, server.base, store, join(dir, "search.json"), code,
	], { timeout: 15_000 });
	const results = await Promise.all([run("first"), run("second")]);
	assert.deepEqual(results.map(result => result.stdout.trim()).sort(), ["saved", "superseded"]);
	assert.equal(readdirSync(store).length, 1);
});

test("写入收紧已有目录权限，且不接管大小写不同的实例", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-oauth-case-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const store = join(dir, "search-oauth");
	mkdirSync(store);
	chmodSync(store, 0o755);
	const token = { access_token: "fixture", refresh_token: "", account_id: "a", scopes: [], expires_at: 1 };
	saveInstanceOAuthToken(store, "Cf", token);
	if (process.platform !== "win32") assert.equal(statSync(store).mode & 0o777, 0o700);
	assert.throws(() => saveInstanceOAuthToken(store, "cf", token), /大小写/);
	assert.deepEqual(readdirSync(store).sort(), ["Cf+a.json"]);
});

test("code_verifier 为 32 字节 base64url，S256 挑战值与之对应", () => {
	const verifier = createCodeVerifier();
	assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
	assert.equal(Buffer.from(verifier, "base64url").length, 32);
	assert.match(codeChallenge(verifier), /^[A-Za-z0-9_-]{43}$/);
	const second = createCodeVerifier();
	assert.notEqual(second, verifier);
	assert.equal(codeChallenge(verifier), createHash("sha256").update(verifier).digest("base64url"));
});

test("授权链接带上当前配置、state 与 PKCE，换发表单不带 client_secret", async (t) => {
	const fixture = await setup((request, response) => {
		if (request.path === "/oauth2/token") sendJson(response, 200, TOKEN_BODY);
		else if (request.path === "/client/v4/accounts") sendJson(response, 200, ACCOUNTS_BODY);
		else sendJson(response, 404, { error: "not_found" });
	});
	t.after(() => fixture.server.close());

	const login = fixture.oauth.beginLogin();
	const url = new URL(login.authorizeUrl);
	assert.equal(url.searchParams.get("response_type"), "code");
	assert.equal(url.searchParams.get("client_id"), "client-1");
	assert.equal(url.searchParams.get("redirect_uri"), `${fixture.server.base}/callback`);
	assert.equal(url.searchParams.get("scope"), SCOPES);
	assert.equal(url.searchParams.get("state"), login.state);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	assert.equal(login.expiresAt, EPOCH + STATE_TTL_MS);
	const challenge = url.searchParams.get("code_challenge") ?? "";
	assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);

	const second = fixture.oauth.beginLogin();
	assert.notEqual(second.state, login.state);

	await fixture.oauth.completeLogin("code-abc", login.state);

	const exchange = fixture.server.requests[0];
	assert.ok(exchange);
	assert.equal(exchange.method, "POST");
	assert.equal(exchange.headers["content-type"], "application/x-www-form-urlencoded");
	assert.equal(exchange.headers.authorization, undefined);
	const form = formOf(exchange);
	assert.equal(form.get("grant_type"), "authorization_code");
	assert.equal(form.get("code"), "code-abc");
	assert.equal(form.get("redirect_uri"), `${fixture.server.base}/callback`);
	assert.equal(form.get("client_id"), "client-1");
	assert.equal(form.has("client_secret"), false);
	const verifier = form.get("code_verifier") ?? "";
	assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
	assert.equal(Buffer.from(verifier, "base64url").length, 32);
	assert.equal(codeChallenge(verifier), challenge);
});

test("同一份混合配置只回填当前登录实例，切号重新登录更新自身字面量且不覆盖既有固定绑定", async (t) => {
	let loginAccount = "acct-42";
	const fixture = await setup((request, response) => {
		if (request.path === "/oauth2/token") sendJson(response, 200, TOKEN_BODY);
		else if (request.path === "/client/v4/accounts") sendJson(response, 200, { success: true, result: [{ id: loginAccount }] });
		else sendJson(response, 404, { error: "not_found" });
	}, "defaults");
	t.after(() => fixture.server.close());
	t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
	const instances = [
		{ id: "defaults" },
		{ id: "empty", keys: [], accountId: "" },
		{ id: "whitespace", mode: "sdk", auth: { type: "bearer" }, accountId: " \t" },
		{ id: "static", keys: ["local-token"] },
		{ id: "declared", keys: ["${MISSING_TOKEN}"] },
		{ id: "pool", mode: "pool", baseUrl: fixture.server.base, keys: [] },
		{ id: "proxy", mode: "proxy", baseUrl: fixture.server.base, keys: [] },
		{ id: "none", auth: { type: "none" } },
		{ id: "header", auth: { type: "header", name: "X-Test" } },
		{ id: "query", auth: { type: "query", name: "token" } },
		{ id: "body", auth: { type: "body", name: "token" } },
		{ id: "disabled", enabled: false },
		{ id: "pinned", accountId: "acct-pinned" },
		{ id: "bound", accountId: "${MISSING_ACCOUNT}" },
		{ id: "other", preset: "tavily" },
	].map((entry) => ({ preset: "cloudflare", ...entry }));
	const source = `\uFEFF{\r\n  // 保留注释\r\n  "instances": ${JSON.stringify(instances)}\r\n}\r\n`;
	writeFileSync(fixture.configPath, source, { mode: 0o600 });

	const login = fixture.oauth.beginLogin();
	const result = await fixture.oauth.completeLogin("code-abc", login.state);

	assert.equal(result.token.access_token, "at-1");
	assert.equal(result.token.refresh_token, "rt-1");
	assert.equal(result.token.account_id, "acct-42");
	assert.equal(result.token.expires_at, Math.floor(EPOCH / 1000) + 3600);
	assert.deepEqual(result.token.scopes, SCOPES.split(" "));
	assert.equal(result.warning, undefined);
	assert.deepEqual(result.updatedInstances, ["defaults"]);

	const accounts = fixture.server.requests.find((item) => item.path === "/client/v4/accounts");
	assert.ok(accounts);
	assert.equal(accounts.url.searchParams.get("per_page"), "50");
	assert.equal(accounts.headers.authorization, "Bearer at-1");

	const firstFile = fixture.tokenFile("acct-42");
	assert.equal(fixture.oauth.tokenPath(), firstFile);
	const stored = JSON.parse(readFileSync(firstFile, "utf8")) as Record<string, unknown>;
	assert.deepEqual(stored, {
		access_token: "at-1",
		refresh_token: "rt-1",
		expires_at: Math.floor(EPOCH / 1000) + 3600,
		scopes: ["browser-rendering.write", "account-settings.read", "offline_access"],
		account_id: "acct-42",
	});
	assert.equal(statSync(firstFile).mode & 0o777, 0o600);
	assert.equal(statSync(fixture.tokenDir).mode & 0o777, 0o700);
	assert.deepEqual(readdirSync(fixture.tokenDir).sort(), ["defaults+acct-42.json"]);
	assert.deepEqual(readdirSync(fixture.dir).sort(), ["search-oauth", "search-oauth.lock.sqlite", "search.json"]);

	const written = readFileSync(fixture.configPath, "utf8");
	assert.match(written, /保留注释/);
	assert.ok(written.startsWith("\uFEFF"));
	assert.doesNotMatch(written, /(?<!\r)\n/);
	assert.equal(statSync(fixture.configPath).mode & 0o777, 0o600);
	const actual = new ConfigStore(fixture.configPath).load({}).file.instances;
	assert.deepEqual(JSON.parse(JSON.stringify(actual)), instances.map((entry) => entry.id === "defaults"
		? { ...entry, accountId: "acct-42", oauthBackfilledAccountId: "acct-42" } : entry));

	// 重新登录并切换账号时，清理旧令牌文件，只更新由 OAuth 写入的字面量 accountId。
	loginAccount = "acct-other";
	const again = await fixture.oauth.completeLogin("second-code", fixture.oauth.beginLogin().state);
	assert.deepEqual(again.updatedInstances, ["defaults"]);
	assert.equal(again.token.account_id, "acct-other");
	assert.equal(again.warning, undefined);
	assert.deepEqual(readdirSync(fixture.tokenDir).sort(), ["defaults+acct-other.json"]);
	const afterRelogin = new ConfigStore(fixture.configPath).load({}).file.instances;
	assert.deepEqual(JSON.parse(JSON.stringify(afterRelogin)), instances.map((entry) => entry.id === "defaults"
		? { ...entry, accountId: "acct-other", oauthBackfilledAccountId: "acct-other" } : entry));

	// 手动固定了 accountId 的实例登录时，不覆盖其手动绑定。
	const pinnedOAuth = new CloudflareOAuth({
		instanceId: "pinned",
		config: fixture.config,
		tokenDir: fixture.tokenDir,
		configPath: fixture.configPath,
		clock: () => fixture.clock.now,
		accountsUrl: `${fixture.server.base}/client/v4/accounts`,
		revokeUrl: `${fixture.server.base}/oauth2/revoke`,
		env: {},
	});
	utimesSync(fixture.configPath, 946684800, 946684800);
	const beforePinned = statSync(fixture.configPath, { bigint: true });
	const beforeContent = readFileSync(fixture.configPath);
	const pinnedLogin = await pinnedOAuth.completeLogin("pinned-code", pinnedOAuth.beginLogin().state);
	assert.deepEqual(pinnedLogin.updatedInstances, []);
	assert.deepEqual(readFileSync(fixture.configPath), beforeContent);
	assert.equal(statSync(fixture.configPath, { bigint: true }).mtimeNs, beforePinned.mtimeNs);
	assert.deepEqual(readdirSync(fixture.tokenDir).sort(), ["defaults+acct-other.json", "pinned+acct-other.json"]);
});

test("切号查询、配置回填或令牌发布失败时保留原令牌和绑定", async (t) => {
	let account = "A";
	let accountError = false;
	const fixture = await setup((req, res) => {
		if (req.path.endsWith("/accounts")) return sendJson(res, accountError ? 403 : 200, { result: [{ id: account }] });
		sendJson(res, 200, { ...TOKEN_BODY, access_token: `token-${account}` });
	});
	t.after(() => fixture.server.close());
	t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
	writeFileSync(fixture.configPath, '{ /* keep */ "instances": [{"id":"cf-main","preset":"cloudflare"}] }');
	const login = () => fixture.oauth.completeLogin("code", fixture.oauth.beginLogin().state);
	await login();
	const original = readFileSync(fixture.configPath);
	const oldToken = readFileSync(fixture.tokenFile("A"));
	account = "B";
	accountError = true;
	await assert.rejects(login(), /未更改现有凭据/);
	assert.deepEqual(readFileSync(fixture.configPath), original);
	accountError = false;
	writeFileSync(fixture.configPath, "{invalid config");
	await assert.rejects(login(), /无法解析/);
	assert.deepEqual(readdirSync(fixture.tokenDir).sort(), ["cf-main+A.json"]);
	assert.equal(readFileSync(fixture.configPath, "utf8"), "{invalid config");
	writeFileSync(fixture.configPath, original);
	mkdirSync(fixture.tokenFile("B"));
	utimesSync(fixture.tokenFile("B"), 1, 1);
	await assert.rejects(login(), (error: NodeJS.ErrnoException) => ["EISDIR", "EPERM", "EACCES"].includes(error.code ?? ""));
	assert.deepEqual(readFileSync(fixture.configPath), original);
	assert.deepEqual(readFileSync(fixture.tokenFile("A")), oldToken);
	assert.equal(fixture.oauth.loadToken()?.access_token, "token-A");
});

test("state 超过 10 分钟失效，且一次授权码只能换一次", async (t) => {
	const fixture = await setup((request, response) => sendJson(response, 200, TOKEN_BODY));
	t.after(() => fixture.server.close());

	const login = fixture.oauth.beginLogin();
	fixture.clock.now += STATE_TTL_MS;
	const expired = await oauthRejection(fixture.oauth.completeLogin("code-late", login.state));
	assert.equal(expired.code, "invalid_state");
	assert.match(expired.message, /10 分钟/);
	assert.equal(fixture.server.requests.length, 0);

	const fresh = fixture.oauth.beginLogin();
	await fixture.oauth.completeLogin("code-abc", fresh.state);
	const reused = await oauthRejection(fixture.oauth.completeLogin("code-abc", fresh.state));
	assert.equal(reused.code, "invalid_state");
	assert.equal(fixture.server.requests.filter((item) => item.path === "/oauth2/token").length, 1);
});

test("临期 60 秒内用 refresh_token 刷新，响应缺字段时沿用旧值", async (t) => {
	const fixture = await setup((request, response) => {
		if (request.path === "/oauth2/token") {
			sendJson(response, 200, { access_token: "at-2", token_type: "bearer", expires_in: 3600 });
			return;
		}
		sendJson(response, 404, { error: "not_found" });
	});
	t.after(() => fixture.server.close());
	writeToken(fixture.tokenFile("acct-42"), {
		access_token: "at-1",
		refresh_token: "rt-1",
		expires_at: Math.floor(fixture.clock.now / 1000) + 30,
		scopes: ["browser-rendering.write"],
		account_id: "acct-42",
	});

	assert.equal(await fixture.oauth.accessToken(), "at-2");

	assert.equal(fixture.server.requests.length, 1);
	const refresh = fixture.server.requests[0];
	assert.ok(refresh);
	assert.equal(refresh.headers["content-type"], "application/x-www-form-urlencoded");
	const form = formOf(refresh);
	assert.equal(form.get("grant_type"), "refresh_token");
	assert.equal(form.get("refresh_token"), "rt-1");
	assert.equal(form.get("client_id"), "client-1");
	assert.equal(form.has("client_secret"), false);

	const stored = JSON.parse(readFileSync(fixture.tokenFile("acct-42"), "utf8")) as Record<string, unknown>;
	assert.equal(stored.access_token, "at-2");
	assert.equal(stored.refresh_token, "rt-1");
	assert.equal(stored.account_id, "acct-42");
	assert.deepEqual(stored.scopes, ["browser-rendering.write"]);
	assert.equal(stored.expires_at, Math.floor(EPOCH / 1000) + 3600);
	assert.equal(statSync(fixture.tokenFile("acct-42")).mode & 0o777, 0o600);
});

test("并发取令牌只发一次刷新请求", async (t) => {
	const fixture = await setup((request, response) =>
		sendJson(response, 200, { access_token: "at-2", token_type: "bearer", expires_in: 3600 }),
	);
	t.after(() => fixture.server.close());
	writeToken(fixture.tokenFile(), {
		access_token: "at-1",
		refresh_token: "rt-1",
		expires_at: Math.floor(fixture.clock.now / 1000) + 30,
		scopes: [],
		account_id: "",
	});

	const tokens = await Promise.all([fixture.oauth.accessToken(), fixture.oauth.accessToken()]);
	assert.deepEqual(tokens, ["at-2", "at-2"]);
	assert.equal(fixture.server.requests.length, 1);
});

test("未临期不发请求，已过期且没有 refresh_token 时报未登录", async (t) => {
	const fixture = await setup((request, response) => sendJson(response, 200, TOKEN_BODY));
	t.after(() => fixture.server.close());
	writeToken(fixture.tokenFile(), {
		access_token: "at-1",
		refresh_token: "rt-1",
		expires_at: Math.floor(fixture.clock.now / 1000) + 600,
		scopes: [],
		account_id: "",
	});
	assert.equal(await fixture.oauth.accessToken(), "at-1");
	assert.equal(fixture.server.requests.length, 0);

	writeToken(fixture.tokenFile(), {
		access_token: "at-1",
		refresh_token: "",
		expires_at: Math.floor(fixture.clock.now / 1000) - 10,
		scopes: [],
		account_id: "",
	});
	const error = await oauthRejection(fixture.oauth.accessToken());
	assert.equal(error.code, "not_logged_in");
	assert.match(error.message, /refresh_token/);
	assert.equal(fixture.server.requests.length, 0);
});

test("令牌文件损坏按未登录处理且不改写原文件", async (t) => {
	const fixture = await setup((request, response) => sendJson(response, 200, TOKEN_BODY));
	t.after(() => fixture.server.close());
	mkdirSync(fixture.tokenDir, { recursive: true, mode: 0o700 });
	writeFileSync(fixture.tokenFile(), "{ not json");

	assert.equal(fixture.oauth.loadToken(), undefined);
	const error = await oauthRejection(fixture.oauth.accessToken());
	assert.equal(error.code, "not_logged_in");
	assert.equal(readFileSync(fixture.tokenFile(), "utf8"), "{ not json");
	assert.equal(fixture.server.requests.length, 0);
});

test("logout 撤销 refresh_token 后删除本地文件", async (t) => {
	const fixture = await setup((request, response) => {
		if (request.path === "/oauth2/revoke") {
			sendJson(response, 200, {});
			return;
		}
		sendJson(response, 404, { error: "not_found" });
	});
	t.after(() => fixture.server.close());
	writeToken(fixture.tokenFile("acct-42"), {
		access_token: "at-1",
		refresh_token: "rt-1",
		expires_at: Math.floor(fixture.clock.now / 1000) + 3600,
		scopes: [],
		account_id: "acct-42",
	});

	const result = await fixture.oauth.logout();
	assert.equal(result.token?.refresh_token, "rt-1");
	assert.equal(result.warning, undefined);
	const revoke = fixture.server.requests[0];
	assert.ok(revoke);
	const form = formOf(revoke);
	assert.equal(form.get("token"), "rt-1");
	assert.equal(form.get("token_type_hint"), "refresh_token");
	assert.equal(form.get("client_id"), "client-1");
	assert.equal(form.has("client_secret"), false);
	assert.equal(fixture.oauth.loadToken(), undefined);
	assert.deepEqual(readdirSync(fixture.tokenDir).sort(), []);
});

test("撤销失败也清除本地令牌，错误里不带令牌", async (t) => {
	const fixture = await setup((request, response) => {
		if (request.path === "/oauth2/revoke") {
			sendJson(response, 400, {
				error: "invalid_token",
				error_description: "token is not valid",
				access_token: "leaked-at",
				refresh_token: "leaked-rt",
			});
			return;
		}
		sendJson(response, 404, { error: "not_found" });
	});
	t.after(() => fixture.server.close());
	writeToken(fixture.tokenFile(), {
		access_token: "at-1",
		refresh_token: "rt-1",
		expires_at: Math.floor(fixture.clock.now / 1000) + 3600,
		scopes: [],
		account_id: "",
	});

	const result = await fixture.oauth.logout();
	assert.equal(result.warning, "撤销授权失败：OAuth 请求被拒绝（invalid_token HTTP 400）：token is not valid");
	assert.doesNotMatch(result.warning ?? "", /leaked/);
	assert.doesNotMatch(result.warning ?? "", /rt-1/);
	assert.equal(fixture.oauth.loadToken(), undefined);
});

test("换发失败保留状态码与 request_id，不打印令牌", async (t) => {
	const fixture = await setup((request, response) => {
		sendJson(
			response,
			400,
			{
				error: "invalid_grant",
				error_description: "authorization code expired",
				access_token: "leaked-at",
				refresh_token: "leaked-rt",
			},
			{ "cf-ray": "9f2b1c9d4e5f-SJC" },
		);
	});
	t.after(() => fixture.server.close());

	const login = fixture.oauth.beginLogin();
	const error = await oauthRejection(fixture.oauth.completeLogin("code-abc", login.state));
	assert.equal(error.code, "invalid_grant");
	assert.equal(error.status, 400);
	assert.equal(error.requestId, "9f2b1c9d4e5f-SJC");
	assert.match(error.message, /invalid_grant HTTP 400/);
	assert.match(error.message, /authorization code expired/);
	assert.match(error.message, /request_id=9f2b1c9d4e5f-SJC/);
	assert.doesNotMatch(error.message, /leaked/);
	assert.equal(fixture.oauth.loadToken(), undefined);
});

test("账号接口失败时保留令牌并给出 warning，配置不被改写", async (t) => {
	const fixture = await setup((request, response) => {
		if (request.path === "/oauth2/token") {
			sendJson(response, 200, TOKEN_BODY);
			return;
		}
		sendJson(response, 403, {
			errors: [{ code: 10000, message: "Authentication error" }],
			success: false,
			result: null,
		});
	});
	t.after(() => fixture.server.close());
	writeFileSync(
		fixture.configPath,
		`{ "instances": [{ "id": "cloudflare", "preset": "cloudflare", "mode": "sdk", "keys": ["test-key"] }] }\n`,
	);
	const before = readFileSync(fixture.configPath, "utf8");

	const login = fixture.oauth.beginLogin();
	const result = await fixture.oauth.completeLogin("code-abc", login.state);

	assert.equal(result.token.access_token, "at-1");
	assert.equal(result.token.account_id, "");
	assert.deepEqual(result.updatedInstances, []);
	assert.match(result.warning ?? "", /accountId 回填失败/);
	assert.match(result.warning ?? "", /accounts_request_failed HTTP 403）：Authentication error/);
	assert.doesNotMatch(result.warning ?? "", /at-1|rt-1/);
	assert.equal(fixture.oauth.loadToken()?.access_token, "at-1");
	assert.deepEqual(readdirSync(fixture.tokenDir).sort(), ["cf-main.json"]);
	assert.equal(readFileSync(fixture.configPath, "utf8"), before);
});

test("网络失败映射为 network_error，不泄露令牌", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-oauth-"));
	const oauth = new CloudflareOAuth({
		instanceId: "cf-main",
		config: {
			clientId: "client-1",
			redirectUri: "https://example.com/callback",
			authorizeUrl: "https://example.com/oauth2/auth",
			tokenUrl: "https://example.com/oauth2/token",
			scopes: SCOPES,
		},
		tokenDir: join(dir, "search-oauth"),
		configPath: join(dir, "search.json"),
		env: {},
		fetch: (() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:443"))) as typeof globalThis.fetch,
	});

	const login = oauth.beginLogin();
	const error = await oauthRejection(oauth.completeLogin("code-abc", login.state));
	assert.equal(error.code, "network_error");
	assert.match(error.message, /ECONNREFUSED/);
	assert.equal(oauth.loadToken(), undefined);
});

test("令牌端点响应缺 access_token 或 expires_in 时报协议错误", async (t) => {
	const fixture = await setup((request, response) =>
		sendJson(response, 200, { token_type: "bearer", expires_in: 3600 }),
	);
	t.after(() => fixture.server.close());

	const login = fixture.oauth.beginLogin();
	const error = await oauthRejection(fixture.oauth.completeLogin("code-abc", login.state));
	assert.equal(error.code, "invalid_token_response");
	assert.match(error.message, /access_token/);
	assert.equal(fixture.oauth.loadToken(), undefined);
});

test("没有 OAuth 回填目标时不创建配置，也不重排已有 JSONC", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-oauth-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "search.json");
	assert.deepEqual(backfillAccountId(path, "acct-42", {}), []);
	assert.deepEqual(readdirSync(dir).sort(), ["search-oauth.lock.sqlite"]);

	const original = '\uFEFF{ /* no targets */ "instances": [{"id":"static","preset":"cloudflare","keys":["$CF_KEY"]}] }\r\n';
	writeFileSync(path, original);
	utimesSync(path, 946684800, 946684800);
	const before = statSync(path, { bigint: true });
	assert.deepEqual(backfillAccountId(path, "acct-42", {}), []);
	assert.deepEqual(readFileSync(path), Buffer.from(original));
	assert.equal(statSync(path, { bigint: true }).mtimeNs, before.mtimeNs);
});

test("OAuth 回填拒绝覆盖读取后被修改的配置", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-oauth-config-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "search.json");
	writeFileSync(path, JSON.stringify({ instances: [
		{ id: "target", preset: "cloudflare" }, { id: "static", preset: "cloudflare", keys: ["$KEY"] },
	] }));
	const concurrent = '{"instances":[]}\n';
	const env = {
		get KEY() {
			writeFileSync(path, concurrent);
			return "test-static";
		},
	};
	assert.throws(() => backfillAccountId(path, "acct-login", env), /配置文件已被其他进程修改/);
	assert.equal(readFileSync(path, "utf8"), concurrent);
	assert.deepEqual(readdirSync(dir).sort(), ["search-oauth.lock.sqlite", "search.json"]);
});

test("buildAuthorizeUrl 使用传入配置，不夹带 client_secret", () => {
	const url = new URL(
		buildAuthorizeUrl(
			{
				clientId: "custom-client",
				redirectUri: "https://example.com/callback",
				authorizeUrl: "https://dash.example.com/oauth2/auth?existing=1",
				tokenUrl: "https://dash.example.com/oauth2/token",
				scopes: "browser-rendering.write",
			},
			"state-1",
			"challenge-1",
		),
	);
	assert.equal(url.origin + url.pathname, "https://dash.example.com/oauth2/auth");
	assert.equal(url.searchParams.get("existing"), "1");
	assert.equal(url.searchParams.get("client_id"), "custom-client");
	assert.equal(url.searchParams.get("scope"), "browser-rendering.write");
	assert.equal(url.searchParams.has("client_secret"), false);
});

test("parseAuthorizationCode 兼容纯 code、回调 URL 与查询串，并校验 state 与错误参数", () => {
	assert.deepEqual(parseAuthorizationCode("  code-123  ", "st-1"), { code: "code-123" });
	assert.deepEqual(
		parseAuthorizationCode("https://browser-run.alxy.app/callback?code=cb-456&state=st-1", "st-1"),
		{ code: "cb-456", state: "st-1" },
	);
	assert.deepEqual(parseAuthorizationCode("?code=q-789&state=st-1", "st-1"), { code: "q-789", state: "st-1" });

	assert.throws(
		() => parseAuthorizationCode("   ", "st-1"),
		(error: unknown) => error instanceof OAuthError && error.code === "invalid_code",
	);
	assert.throws(
		() => parseAuthorizationCode("https://browser-run.alxy.app/callback?code=cb-456&state=wrong", "st-1"),
		(error: unknown) => error instanceof OAuthError && error.code === "invalid_state",
	);
	assert.throws(
		() =>
			parseAuthorizationCode(
				"https://browser-run.alxy.app/callback?error=access_denied&error_description=denied",
				"st-1",
			),
		(error: unknown) => error instanceof OAuthError && error.code === "access_denied" && /denied/.test(error.message),
	);
});

test("实例令牌文件名构造与解析遵循 <instanceId>+<accountId>.json 规则", () => {
	assert.equal(instanceTokenFileName("cf-1", "acct-9"), "cf-1+acct-9.json");
	assert.equal(instanceTokenFileName("cf-1", ""), "cf-1.json");
	assert.equal(instanceTokenFileName("cf-1", "../evil/acct"), "cf-1+evilacct.json");
	assert.equal(instanceIdFromTokenFile("cf-1+acct-9.json"), "cf-1");
	assert.equal(instanceIdFromTokenFile("cf-1.json"), "cf-1");
	assert.equal(instanceIdFromTokenFile("cf-1+acct-9.json.tmp"), undefined);
	assert.equal(instanceIdFromTokenFile("cf-1+a+b.json"), undefined);
	assert.equal(instanceIdFromTokenFile("cf-1+.json"), undefined);
	assert.equal(isInstanceTokenFile("cf-1+acct-9.json", "cf-1"), true);
	assert.equal(isInstanceTokenFile("cf-10+acct-9.json", "cf-1"), false);
});

test("migrateLegacyOAuthToken 按情况直接转换或保留旧版 search-oauth.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-search-legacy-migrate-"));
	const legacyTokenPath = join(dir, "search-oauth.json");
	const tokenDir = join(dir, "search-oauth");

	try {
		// 1. 无目标实例时保留旧文件，不做迁移。
		writeToken(legacyTokenPath, {
			access_token: "at-legacy",
			refresh_token: "rt-legacy",
			expires_at: Math.floor(EPOCH / 1000) + 3600,
			scopes: ["offline_access"],
			account_id: "acct-legacy",
		});
		assert.deepEqual(migrateLegacyOAuthToken({ legacyTokenPath, tokenDir, instanceIds: [] }), []);
		assert.equal(readdirSync(dir).includes("search-oauth.json"), true);

		// 2. 有损坏旧文件时不删不改。
		const brokenPath = join(dir, "broken.json");
		writeFileSync(brokenPath, "{ broken");
		assert.deepEqual(migrateLegacyOAuthToken({ legacyTokenPath: brokenPath, tokenDir, instanceIds: ["cf-1"] }), []);
		assert.equal(readFileSync(brokenPath, "utf8"), "{ broken");

		const options = { legacyTokenPath, tokenDir, instanceIds: ["cf-1", "cf-2"] };
		assert.deepEqual(migrateLegacyOAuthToken(options), []);
		mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
		const old = readFileSync(legacyTokenPath);
		writeFileSync(join(tokenDir, "cf-1.json"), "{ corrupted");
		assert.throws(() => migrateLegacyOAuthToken({ ...options, instanceIds: ["cf-1"] }), /未覆盖/);
		assert.deepEqual(readFileSync(legacyTokenPath), old);
		writeToken(join(tokenDir, "cf-1.json"), { access_token: "newer", expires_at: 99 });
		assert.throws(() => migrateLegacyOAuthToken({ ...options, targetId: "cf-1" }), /未覆盖/);
		assert.deepEqual(readFileSync(legacyTokenPath), old);
		assert.deepEqual(migrateLegacyOAuthToken({ ...options, targetId: "cf-2" }), ["cf-2"]);
		assert.equal(readdirSync(dir).includes("search-oauth.json"), false);
		assert.deepEqual(readdirSync(tokenDir).sort(), ["cf-1.json", "cf-2+acct-legacy.json"]);
		assert.equal(statSync(join(tokenDir, "cf-2+acct-legacy.json")).mode & 0o777, 0o600);

		writeFileSync(legacyTokenPath, old);
		assert.deepEqual(migrateLegacyOAuthToken({ ...options, instanceIds: ["cf-2"] }), ["cf-2"]);
		assert.equal(readdirSync(dir).includes("search-oauth.json"), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
