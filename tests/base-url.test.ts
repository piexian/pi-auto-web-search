import test from "node:test";
import assert from "node:assert/strict";
import { assertBaseUrl, canonicalBase, isLoopbackHost, joinUrl, parseBaseUrl } from "../src/base-url.ts";

test("拒绝非 http(s) 地址", () => {
	assert.equal(parseBaseUrl("ftp://api.example.com"), undefined);
	assert.equal(parseBaseUrl("api.example.com"), undefined);
	assert.throws(() => assertBaseUrl("ftp://api.example.com", "baseUrl"), /baseUrl/);
});

test("拒绝带账号密码与查询串、fragment 的地址", () => {
	assert.equal(parseBaseUrl("https://user:pass@api.example.com"), undefined);
	assert.equal(parseBaseUrl("https://user@api.example.com"), undefined);
	assert.equal(parseBaseUrl("https://api.example.com?x=1"), undefined);
	assert.equal(parseBaseUrl("https://api.example.com#frag"), undefined);
	assert.throws(() => assertBaseUrl("https://user:pass@api.example.com", "baseUrl"), /账号密码/);
	assert.throws(() => assertBaseUrl("https://api.example.com?x=1", "baseUrl"), /查询串/);
});

test("结尾版本段与结尾斜杠都规范化掉", () => {
	assert.equal(canonicalBase("https://api.firecrawl.dev/v2"), "https://api.firecrawl.dev");
	assert.equal(canonicalBase("https://api.firecrawl.dev/v2/"), "https://api.firecrawl.dev");
	assert.equal(canonicalBase("https://api.cloudflare.com/client/v4"), "https://api.cloudflare.com/client");
	assert.equal(canonicalBase("https://api.example.com/v1beta"), "https://api.example.com");
	assert.equal(canonicalBase("https://api.example.com/gateway"), "https://api.example.com/gateway");
	assert.equal(assertBaseUrl("https://api.firecrawl.dev/v2/", "baseUrl"), "https://api.firecrawl.dev");
});

test("loopback 主机名仅允许本机 HTTP 携带凭证", () => {
	assert.equal(isLoopbackHost("localhost"), true);
	assert.equal(isLoopbackHost("127.0.0.1"), true);
	assert.equal(isLoopbackHost("[::1]"), true);
	assert.equal(isLoopbackHost("api.example.com"), false);
});

test("joinUrl 只出现一个版本段，Cloudflare 路径自带 /v4", () => {
	assert.equal(joinUrl("https://api.firecrawl.dev/v2", "/v2/search"), "https://api.firecrawl.dev/v2/search");
	assert.equal(joinUrl("https://api.firecrawl.dev", "/v2/search"), "https://api.firecrawl.dev/v2/search");
	assert.equal(joinUrl("https://api.firecrawl.dev/", "v2/search"), "https://api.firecrawl.dev/v2/search");
	assert.equal(
		joinUrl("https://api.cloudflare.com/client/v4", "/v4/accounts/{accountId}/ai/websearch"),
		"https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/websearch",
	);
});
