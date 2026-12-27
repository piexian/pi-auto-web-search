import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runToolCall } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createFetchTool, createSearchTool, SearchRuntime } from "../src/tools.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const TOOL_CONTEXT = { cwd: process.cwd() } as unknown as ExtensionToolContext;

function harness(instances: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-prefilter-msg-"));
	const configPath = join(dir, "search.json");
	writeFileSync(configPath, `${JSON.stringify({ instances, ...extra }, null, 2)}\n`, "utf8");
	return { dir, configPath, runtime: new SearchRuntime({ configPath, env: {} }) };
}

function textOf(content: readonly { type: string; text?: string }[]): string {
	const first = content[0];
	return first?.type === "text" ? first.text ?? "" : "";
}

function anysearchInstance(id: string, base: string): Record<string, unknown> {
	return { id, preset: "anysearch", mode: "sdk", baseUrl: base, keys: [] };
}

function tavilyInstance(id: string, base: string): Record<string, unknown> {
	return { id, preset: "tavily", mode: "sdk", baseUrl: base, keys: ["key-a"] };
}

async function runSearchTool(runtime: SearchRuntime, args: JsonObject) {
	const tool = createSearchTool(runtime);
	const call = fauxToolCall(tool.name, args);
	return runToolCall(call, {
		tools: [{ ...tool, execute: (id, a, signal) => tool.execute(id, a, signal, undefined, TOOL_CONTEXT) }],
		context: { messages: [] },
		assistantMessage: fauxAssistantMessage(call),
	});
}

test("显式 anysearch 带不支持参数时提示去除供应商指定，改取值无效且不外泄实例名", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 500, { detail: "should not be called" }));
	t.after(() => server.close());
	const { dir, runtime } = harness([
		anysearchInstance("PRIVATE_ANY_INSTANCE", server.base),
		tavilyInstance("PRIVATE_TAV_INSTANCE", server.base),
	], { defaultChain: ["PRIVATE_ANY_INSTANCE", "PRIVATE_TAV_INSTANCE"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const first = await runSearchTool(runtime, { query: "gemini docs", provider: "anysearch", domains: ["ai.google.dev"], freshness: "year" });
	assert.equal(first.isError, true);
	const text1 = textOf(first.result.content);
	assert.match(text1, /当前供应商 anysearch 不支持 domains、freshness/);
	assert.match(text1, /请去除供应商指定/);
	assert.match(text1, /省略 provider/);
	assert.match(text1, /修改不支持的参数取值无效/);
	const out1 = first.result.structuredContent as JsonObject;
	assert.deepEqual(out1.attempts, []);
	assert.deepEqual(out1.unattempted, []);
	assert.deepEqual(out1.prefiltered, [{ provider: "anysearch", gaps: ["domains", "freshness"] }]);
	const publicPayload1 = JSON.stringify([first.result.content, first.result.structuredContent]);
	assert.doesNotMatch(publicPayload1, /PRIVATE_|"instance"/);
	assert.ok(!publicPayload1.includes(dir) && !publicPayload1.includes(server.base));
	// 本地 details 仍保留实例级诊断，供 TUI 与排查使用。
	assert.match(JSON.stringify(first.result.details), /PRIVATE_ANY_INSTANCE/);

	// 复现模型把 freshness 从 year 改成 day 重试同一供应商：仍然本地拦截，且提示去除供应商指定。
	const second = await runSearchTool(runtime, { query: "gemini docs", provider: "anysearch", freshness: "day" });
	assert.equal(second.isError, true);
	assert.match(textOf(second.result.content), /当前供应商 anysearch 不支持 freshness，请去除供应商指定/);
	assert.equal(server.requests.length, 0);
});

test("web-fetch 指定供应商遇到不支持的格式时也提示去除供应商指定", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 500, { detail: "should not be called" }));
	t.after(() => server.close());
	const { dir, runtime } = harness([anysearchInstance("PRIVATE_ANY_FETCH", server.base)], { fetchChain: ["PRIVATE_ANY_FETCH"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const result = await createFetchTool(runtime).execute(
		"id",
		{ url: "https://example.com/doc", provider: "anysearch", format: "html" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(result.isError, true);
	const text = textOf(result.content);
	assert.match(text, /当前供应商 anysearch 不支持 html/);
	assert.match(text, /请去除供应商指定/);
	assert.doesNotMatch(text, /修改不支持的参数取值无效/);
	assert.doesNotMatch(JSON.stringify([result.content, result.structuredContent]), /PRIVATE_ANY_FETCH/);
	assert.equal(server.requests.length, 0);
});

test("指定不在当前链上的供应商时明确说明链上无该供应商并列出可用替代", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 200, { results: [] }));
	t.after(() => server.close());
	const { dir, runtime } = harness([
		tavilyInstance("PRIVATE_TV_FETCH_ONLY", server.base),
		anysearchInstance("PRIVATE_ANY_IN_CHAIN", server.base),
	], { defaultChain: ["PRIVATE_ANY_IN_CHAIN"], fetchChain: ["PRIVATE_TV_FETCH_ONLY"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const result = await createSearchTool(runtime).execute(
		"id",
		{ query: "q", provider: "tavily" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(result.isError, true);
	const text = textOf(result.content);
	assert.match(text, /当前链上没有 tavily 供应商/);
	assert.match(text, /anysearch/);
	assert.doesNotMatch(text, /\/search/);
	assert.deepEqual((result.structuredContent as JsonObject).attempts, []);
	assert.doesNotMatch(JSON.stringify([result.content, result.structuredContent]), /PRIVATE_/);
	assert.equal(server.requests.length, 0);
});

test("默认链预筛跳过项在失败文本与 structuredContent 可见，且不计入尝试链和降级", async (t) => {
	const anyServer = await startMockServer((_request, response) =>
		sendJson(response, 200, { code: 0, data: { results: [{ title: "any", url: "https://example.com/any" }] } }),
	);
	const failServer = await startMockServer((_request, response) => sendJson(response, 503, { detail: "down" }));
	const okServer = await startMockServer((_request, response) =>
		sendJson(response, 200, { results: [{ title: "T", url: "https://example.com/t", content: "snip" }] }),
	);
	t.after(() => Promise.all([anyServer.close(), failServer.close(), okServer.close()]));

	const failedHarness = harness([
		anysearchInstance("PRIVATE_PREF_ANY", anyServer.base),
		tavilyInstance("PRIVATE_FAIL_TAV", failServer.base),
	], { defaultChain: ["PRIVATE_PREF_ANY", "PRIVATE_FAIL_TAV"] });
	t.after(() => rmSync(failedHarness.dir, { recursive: true, force: true }));

	const failed = await createSearchTool(failedHarness.runtime).execute(
		"id",
		{ query: "q", freshness: "month" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(failed.isError, true);
	const failedText = textOf(failed.content);
	assert.match(failedText, /尝试链：tavily/);
	assert.match(failedText, /参数预筛跳过/);
	assert.match(failedText, /anysearch 不支持 freshness/);
	const failedOut = failed.structuredContent as JsonObject;
	assert.deepEqual(failedOut.attempts, [{ provider: "tavily", code: "server", status: 503 }]);
	assert.deepEqual(failedOut.prefiltered, [{ provider: "anysearch", gaps: ["freshness"] }]);
	assert.doesNotMatch(JSON.stringify([failed.content, failed.structuredContent]), /PRIVATE_/);
	assert.match(JSON.stringify(failed.details), /PRIVATE_PREF_ANY/);
	assert.equal(anyServer.requests.length, 0);

	const okHarness = harness([
		anysearchInstance("PRIVATE_OK_PREF_ANY", anyServer.base),
		tavilyInstance("PRIVATE_OK_TAV", okServer.base),
	], { defaultChain: ["PRIVATE_OK_PREF_ANY", "PRIVATE_OK_TAV"] });
	t.after(() => rmSync(okHarness.dir, { recursive: true, force: true }));

	const ok = await createSearchTool(okHarness.runtime).execute(
		"id",
		{ query: "q", freshness: "month" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.ok(!ok.isError);
	assert.equal(ok.details.degraded, false);
	assert.match(textOf(ok.content), /备注：.*anysearch 不支持 freshness/);
	assert.match(textOf(ok.content), /tavily/);
	const okOut = ok.structuredContent as JsonObject;
	assert.equal(okOut.degraded, false);
	assert.equal(anyServer.requests.length, 0);
});

test("有预筛跳过项后请求被取消，模型文本仍严格为请求已取消", async (t) => {
	const controller = new AbortController();
	const server = await startMockServer(() => {
		controller.abort();
	});
	t.after(() => server.close());

	const { dir, runtime } = harness([
		anysearchInstance("PRIVATE_ABORT_ANY", server.base),
		tavilyInstance("PRIVATE_ABORT_TAV", server.base),
	], { defaultChain: ["PRIVATE_ABORT_ANY", "PRIVATE_ABORT_TAV"] });
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const result = await createSearchTool(runtime).execute(
		"id",
		{ query: "q", freshness: "week" },
		controller.signal,
		undefined,
		TOOL_CONTEXT,
	);
	assert.equal(result.isError, true);
	assert.equal(textOf(result.content), "请求已取消");
	const out = result.structuredContent as JsonObject;
	assert.equal(out.error, "请求已取消");
});

test("空白 provider 与 country 按省略处理，非空非法值仍拒绝且不改原入参", async (t) => {
	const server = await startMockServer((_request, response) =>
		sendJson(response, 200, { results: [{ title: "T", url: "https://example.com/t", content: "snip" }] }),
	);
	t.after(() => server.close());
	const { dir, runtime } = harness([tavilyInstance("TAV_DEFAULT", server.base)]);
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	for (const blank of ["", "   "]) {
		const nested = await runSearchTool(runtime, { query: "q", provider: blank, country: blank });
		assert.ok(!nested.isError, `provider=${JSON.stringify(blank)} 应走默认链成功`);
		assert.match(textOf(nested.result.content), /供应商 tavily/);
		assert.doesNotMatch(textOf(nested.result.content), /country=/);

		// 直接调用 execute（绕过 prepareArguments）同样把空白 provider/country 当未传。
		const direct = await createSearchTool(runtime).execute(
			"id",
			{ query: "q", provider: blank as never, country: blank },
			undefined,
			undefined,
			TOOL_CONTEXT,
		);
		assert.ok(!direct.isError);
	}

	// 非空但带首尾空白的 provider 不做模糊匹配，按不支持的供应商拒绝。
	const padded = await runSearchTool(runtime, { query: "q", provider: " tavily " });
	assert.equal(padded.isError, true);
	assert.match(textOf(padded.result.content), /不支持此 provider/);

	const input = { query: "q", provider: "" };
	const tool = createSearchTool(runtime);
	const prepared = tool.prepareArguments?.(input) as Record<string, unknown>;
	assert.equal("provider" in prepared, false);
	assert.equal("provider" in input, true);
	assert.equal(input.provider, "");

	const before = server.requests.length;
	const badProvider = await runSearchTool(runtime, { query: "q", provider: "not-a-provider" });
	assert.equal(badProvider.isError, true);
	assert.match(textOf(badProvider.result.content), /不支持此 provider/);

	const badCountry = await runSearchTool(runtime, { query: "q", country: "USA" });
	assert.equal(badCountry.isError, true);
	assert.match(textOf(badCountry.result.content), /country 必须/);
	assert.equal(server.requests.length, before);
});

test("取值、长度、数量与组合类预筛缺口给出改取值建议而非误称改取值无效", async (t) => {
	const server = await startMockServer((_request, response) => sendJson(response, 500, { detail: "should not be called" }));
	t.after(() => server.close());
	const baidu: Record<string, unknown> = { id: "PRIVATE_BAIDU", preset: "baidu", mode: "sdk", baseUrl: server.base, keys: ["key-a"] };
	const tencent: Record<string, unknown> = { id: "PRIVATE_TENCENT", preset: "tencent", mode: "sdk", baseUrl: server.base, keys: ["key-a"] };
	const any = anysearchInstance("PRIVATE_ANY_VALUE", server.base);
	const { dir, runtime } = harness([baidu, tencent, any], {
		defaultChain: ["PRIVATE_BAIDU", "PRIVATE_TENCENT", "PRIVATE_ANY_VALUE"],
	});
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	// contents=markdown 是取值受限，参数名为 contents。
	const contentsResult = await createSearchTool(runtime).execute(
		"id",
		{ query: "q", provider: "tencent", contents: "markdown" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	const contentsText = textOf(contentsResult.content);
	assert.equal(contentsResult.isError, true);
	assert.match(contentsText, /当前供应商 tencent 不支持 contents=markdown，请去除供应商指定/);
	assert.match(contentsText, /把 contents 参数改为该供应商支持的取值或省略 contents 参数/);
	assert.doesNotMatch(contentsText, /修改不支持的参数取值无效/);

	// query 超长要缩短 query，不能说“省略参数”。
	const longQuery = await createSearchTool(runtime).execute(
		"id",
		{ query: "词".repeat(80), provider: "baidu" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	const longQueryText = textOf(longQuery.content);
	assert.equal(longQuery.isError, true);
	assert.match(longQueryText, /缩短 query 到长度限制以内/);
	assert.doesNotMatch(longQueryText, /修改不支持的参数取值无效|必须省略这些参数/);

	// domains 数量上限与组合互斥分别给减量与去掉其一的建议。
	const tooManyDomains = await createSearchTool(runtime).execute(
		"id",
		{ query: "q", provider: "tencent", domains: ["a.com", "b.com"] },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.match(textOf(tooManyDomains.content), /多个 domains/);
	assert.match(textOf(tooManyDomains.content), /减少 domains 数量到上限以内/);

	const bothLists = await createSearchTool(runtime).execute(
		"id",
		{ query: "q", provider: "tencent", domains: ["a.com"], excludeDomains: ["b.com"] },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	assert.match(textOf(bothLists.content), /不要同时传 domains 与 excludeDomains/);

	// 默认链混合缺口：纯参数缺口与取值缺口分别给出对应建议，不统一写“去掉不支持的参数”。
	const mixedDefault = await createSearchTool(runtime).execute(
		"id",
		{ query: "q", freshness: "week", contents: "markdown" },
		undefined,
		undefined,
		TOOL_CONTEXT,
	);
	const mixedText = textOf(mixedDefault.content);
	assert.equal(mixedDefault.isError, true);
	// baidu 与 tencent 不支持 contents=markdown，anysearch 不支持 freshness，全部预筛跳过。
	assert.match(mixedText, /anysearch 不支持 freshness/);
	assert.match(mixedText, /tencent 不支持 contents=markdown/);
	assert.match(mixedText, /参数本身不支持的字段 freshness 修改取值无效，需整个省略/);
	assert.match(mixedText, /把 contents 参数改为该供应商支持的取值/);
	assert.doesNotMatch(mixedText, /请去掉不支持的参数后重试/);
	assert.doesNotMatch(JSON.stringify([mixedDefault.content, mixedDefault.structuredContent]), /PRIVATE_/);
	assert.equal(server.requests.length, 0);
});
