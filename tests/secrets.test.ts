import test from "node:test";
import assert from "node:assert/strict";
import { resolveSecret, secretVariables } from "../src/secrets.ts";

const env = { FOO: "bar", EMPTY: "" };

test("${VAR} 替换成变量值", () => {
	assert.equal(resolveSecret("pre-${FOO}-post", env), "pre-bar-post");
});

test("$VAR 替换成变量值", () => {
	assert.equal(resolveSecret("pre-$FOO-post", env), "pre-bar-post");
	assert.equal(resolveSecret("$FOO", env), "bar");
});

test("$$ 转义成单个 $", () => {
	assert.equal(resolveSecret("pa$$word", env), "pa$word");
	assert.equal(resolveSecret("$$FOO", env), "$FOO");
});

test("$! 转义成 !", () => {
	assert.equal(resolveSecret("a$!b", env), "a!b");
});

test("变量缺失时整条值未解析", () => {
	assert.equal(resolveSecret("${NOPE}", env), undefined);
	assert.equal(resolveSecret("pre-${NOPE}", env), undefined);
	assert.equal(resolveSecret("${FOO}${NOPE}", env), undefined);
	assert.equal(resolveSecret("${EMPTY}", env), undefined);
});

test("! 开头的值直接视为未配置", () => {
	assert.equal(resolveSecret("!echo secret", env), undefined);
	assert.equal(resolveSecret("!${FOO}", env), undefined);
});

test("非法变量名按字面保留", () => {
	assert.equal(resolveSecret("${1BAD}", env), "${1BAD}");
	assert.equal(resolveSecret("${not-valid}", env), "${not-valid}");
	assert.equal(resolveSecret("$1BAD", env), "$1BAD");
	assert.equal(resolveSecret("${FOO", env), "${FOO");
});

test("普通文本原样返回，空值未配置", () => {
	assert.equal(resolveSecret("plain-key", env), "plain-key");
	assert.equal(resolveSecret("", env), undefined);
	assert.equal(resolveSecret(undefined, env), undefined);
});

test("secretVariables 列出待解析变量名", () => {
	assert.deepEqual(secretVariables("${A}/$B/plain/$$C"), ["A", "B"]);
	assert.deepEqual(secretVariables("plain"), []);
});
