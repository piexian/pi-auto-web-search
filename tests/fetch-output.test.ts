import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverAndLoadExtensions, type ExtensionCommandContext, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { createFetchTool } from "../src/tools.ts";
import { sendJson, startMockServer } from "./mock-server.ts";

const entry = fileURLToPath(new URL("../extensions/web-search.ts", import.meta.url));
const url = "https://example.com/page";
const limit = 12_000;

async function register(t: TestContext, instances: { id: string; preset: string; baseUrl: string }[]) {
	const dir = mkdtempSync(join(tmpdir(), "pi-fetch-output-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "search.json");
	writeFileSync(path, JSON.stringify({
		instances: instances.map((instance) => ({ ...instance, mode: "sdk", keys: ["test-key"], accountId: "acct" })),
		fetchChain: instances.map((instance) => instance.id),
	}));
	const original = process.env.PI_SEARCH_CONFIG;
	process.env.PI_SEARCH_CONFIG = path;
	try {
		const loaded = await discoverAndLoadExtensions([entry], dir, dir);
		assert.deepEqual(loaded.errors, []);
		const extension = loaded.extensions[0];
		const tool = extension?.tools.get("web-fetch")?.definition as ReturnType<typeof createFetchTool> | undefined;
		const command = extension?.commands.get("search");
		assert.ok(tool && command);
		return {
			fetch: (args: Parameters<typeof tool.execute>[1]) => tool.execute("id", args, undefined, undefined, { cwd: dir } as ExtensionToolContext),
			async status() {
				let text = "";
				await command.handler("status", { ui: { notify: (message: string) => { text = message; } } } as ExtensionCommandContext);
				return text;
			},
		};
	} finally {
		if (original === undefined) delete process.env.PI_SEARCH_CONFIG;
		else process.env.PI_SEARCH_CONFIG = original;
	}
}

test("注册的 web-fetch 原样返回原生纯文本，只转换 Markdown，并标记超长文本预览", async (t) => {
	let raw = " \t# heading\r\n\n**literal** __literal__ `code` [x](y)\n```js\n# raw\n```\n\n\n  ";
	const server = await startMockServer((request, response) => {
		if (request.path === "/native/extract") return sendJson(response, 200, { results: [{ raw_content: raw }] });
		sendJson(response, 200, { success: true, data: { markdown: raw, html: raw } });
	});
	t.after(() => server.close());
	const { fetch } = await register(t, [
		{ id: "native", preset: "tavily", baseUrl: `${server.base}/native` },
		{ id: "tavily", preset: "firecrawl", baseUrl: `${server.base}/markdown` },
	]);
	for (const text of [raw, " \t\r\n  "]) {
		raw = text;
		const result = await fetch({ url, format: "text", provider: "tavily" });
		assert.ok(!result.isError);
		assert.deepEqual(server.requests.at(-1)?.json, { urls: [url], format: "text" });
		assert.equal((result.structuredContent as { content: string }).content, text);
		assert.ok(result.content[0]?.type === "text" && result.content[0].text.endsWith(`\n\n${text}`));
	}
	raw = "# Title\n\n**bold** and [link](https://example.com)";
	const converted = await fetch({ url, format: "text", provider: "firecrawl" });
	assert.equal((converted.structuredContent as { content: string }).content, "Title\n\nbold and link");
	assert.deepEqual(server.requests.at(-1)?.json, { url, formats: ["markdown"], maxAge: 0 });

	raw = "# " + "a".repeat(limit);
	for (const format of ["markdown", "text", "html"] as const) {
		const provider = format === "html" ? "firecrawl" : "tavily";
		const result = await fetch({ url, format, provider });
		const data = result.structuredContent as { content: string; truncated: boolean; chars: number };
		assert.equal(data.truncated, true);
		assert.equal(data.chars, limit);
		assert.equal(data.content, raw.slice(0, limit));
		assert.ok(result.content[0]?.type === "text" && result.content[0].text.includes("正文已截断到 12000 字符"));
	}
});

test("注册的 web-fetch 在序列化边界完整返回 JSON 和 links，超限不重试并保留真实路由", async (t) => {
	const schema = { type: "object", properties: { value: { type: "string" } } };
	let value: { value: string } | string[] = [];
	const server = await startMockServer((request, response) => {
		if (request.path.startsWith("/down/")) return sendJson(response, 503, { detail: "private-upstream-error" });
		if (request.path.startsWith("/cf/")) return sendJson(response, 200, { success: true, result: value });
		sendJson(response, 200, { success: true, data: { json: value, links: value } });
	});
	t.after(() => server.close());
	for (const provider of ["firecrawl", "cloudflare"] as const) {
		const prefix = provider === "firecrawl" ? "fc" : "cf";
		const { fetch, status } = await register(t, [
			{ id: "private-skip", preset: "tavily", baseUrl: `${server.base}/skip` },
			{ id: "private-down", preset: "firecrawl", baseUrl: `${server.base}/down` },
			{ id: "private-hit", preset: provider, baseUrl: `${server.base}/${prefix}` },
			{ id: "private-next", preset: "firecrawl", baseUrl: `${server.base}/next` },
		]);
		for (const format of ["json", "links"] as const) {
			const makeValue = (padding: string) => format === "links"
				? [`https://page.example/页/${padding}`] : { value: `引号"${padding}` };
			for (const size of [limit - 1, limit, limit + 1]) {
				value = makeValue("z".repeat(size - JSON.stringify(makeValue("")).length));
				const before = server.requests.length;
				const result = await fetch(format === "json" ? { url, schema } : { url, format });
				const calls = server.requests.slice(before);
				const hitPath = provider === "firecrawl" ? "/fc/v2/scrape" : `/cf/v4/accounts/acct/browser-rendering/${format}`;
				assert.deepEqual(calls.map(({ path }) => path), ["/down/v2/scrape", hitPath]);
				if (format === "json") {
					assert.deepEqual(calls[1]?.json, provider === "firecrawl"
						? { url, formats: [{ type: "json", schema }], maxAge: 0 }
						: { url, response_format: { type: "json_schema", json_schema: schema } });
				}
				if (size <= limit) {
					assert.ok(!result.isError);
					const data = result.structuredContent as { format: string; chars: number; content: string; truncated: boolean };
					assert.equal(data.format, format);
					assert.equal(data.chars, size);
					assert.equal(data.truncated, false);
					assert.deepEqual(JSON.parse(data.content), value);
					continue;
				}
				assert.equal(result.isError, true);
				const failure = result.structuredContent as { error: string; attempts: unknown[]; unattempted: unknown[] };
				assert.match(failure.error, /本地输出超限.*12001.*12000/);
				assert.deepEqual(failure.attempts, [{ provider: "firecrawl", code: "server", status: 503 }]);
				assert.deepEqual(failure.unattempted, [{ provider: "firecrawl" }]);
				assert.ok(!("content" in failure));
				assert.doesNotMatch(JSON.stringify([result.content, failure]), /zzzz|private-/);
				assert.equal(result.details.instance, "private-hit");
				assert.equal(result.details.providerUsed, provider);
				assert.equal(result.details.degraded, true);
				assert.match(result.details.diagnostics?.join("；") ?? "", /private-skip.*private-down.*503.*未尝试：private-next/);
				const local = await status();
				assert.match(local, /上次命中：private-hit/);
				assert.match(local, /private-down[^\n]*上次错误 server 503/);
				assert.doesNotMatch(local, /private-hit[^\n]*上次错误/);
			}
		}
	}
});
