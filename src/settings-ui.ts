import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	callableInstance,
	type ConfigFile,
	type ConfigStore,
	type InstanceMode,
	type LoadedConfig,
	type ResolvedInstance,
} from "./config.ts";
import { maskKey, type KeyState } from "./key-pool.ts";
import { isPresetId, PRESETS, type PresetId } from "./presets.ts";
import { secretVariables } from "./secrets.ts";

/** 面板用到的服务能力，由 SearchService 实现。 */
export interface PanelService {
	search(request: { query: string; limit?: number; instance?: string }): Promise<{
		instance: string;
		providerUsed: string;
		degraded: boolean;
		results: readonly { title: string; url: string }[];
	}>;
	poolState(instanceId: string): KeyState[];
}

/** 面板用到的运行期状态，由 SearchRuntime 实现。 */
export interface PanelSource {
	readonly configPath: string;
	readonly env: NodeJS.ProcessEnv;
	readonly store: ConfigStore;
	snapshot(): { config: LoadedConfig; service: PanelService };
	/** 配置写入后丢弃缓存，让下一次 snapshot 重新解析。 */
	reload(): void;
	recordFailure(instance: string, message: string): void;
	clearFailure(instance: string): void;
	lastFailure(instance: string): string | undefined;
}

export interface PanelOptions {
	source: PanelSource;
	env?: NodeJS.ProcessEnv;
	/** 失败翻译，由调用方注入，避免面板与工具层互相依赖。 */
	failureText?: (error: unknown, configPath: string) => string;
}

/** 面板行的固定文案，集中一处便于测试引用的同时保持改词只改一处。 */
export const PANEL_CHOICES = {
	create: "＋ 新建实例",
	exit: "退出",
	edit: "编辑",
	test: "测试连接",
	remove: "删除",
	back: "返回",
	keys: "替换凭据",
	baseUrl: "修改 baseUrl",
	accountId: "修改 accountId",
	xSearch: "x_search 开关",
	xSearchOn: "开启",
	xSearchOff: "关闭",
	enabled: "启用或禁用",
	enable: "启用",
	disable: "禁用",
} as const;

const PANEL_TITLE = "搜索实例";

const TEST_QUERY = "pi coding agent";

const MODES: readonly InstanceMode[] = ["sdk", "pool", "proxy"];

/** 新建实例时凭证输入框的占位提示，只给变量名，不预填真实值。 */
const KEY_PLACEHOLDER: Readonly<Record<PresetId, string>> = {
	tavily: "${TAVILY_API_KEY}",
	exa: "${EXA_API_KEY}",
	firecrawl: "${FIRECRAWL_API_KEY}",
	deepseek: "${DEEPSEEK_API_KEY}",
	xai: "${XAI_API_KEY}",
	cloudflare: "${CF_API_TOKEN}",
	anysearch: "anysearch 可匿名，留空即可",
	tencent: "${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}",
};

/** 面板里显示的一行。 */
export interface InstanceRow {
	id: string;
	/** 一行摘要，凭证已打码。 */
	label: string;
}

interface Deps {
	source: PanelSource;
	env: NodeJS.ProcessEnv;
	failureText: (error: unknown, configPath: string) => string;
}

type PanelState =
	| { ok: true; config: LoadedConfig; service: PanelService }
	| { ok: false; error: string };

type WriteResult = { ok: true; config: LoadedConfig } | { ok: false; error: string };

/** 凭证展示：变量引用只显示变量名，字面量只留前四位。 */
export function maskedKey(key: string): string {
	return secretVariables(key).length > 0 ? key : maskKey(key);
}

/** 面板列表：每个实例一行，带状态、打码后的凭证、冷却与上次错误。 */
export function instanceRows(
	source: PanelSource,
	config: LoadedConfig,
	service?: PanelService,
): InstanceRow[] {
	return config.instances.map((instance) => ({
		id: instance.id,
		label: rowLabel(source, instance, service),
	}));
}

/** /search 无参数时打开面板：列出实例、新建、编辑、删除、测试连接。 */
export async function openSearchPanel(
	ctx: ExtensionCommandContext,
	options: PanelOptions,
): Promise<void> {
	const deps: Deps = {
		source: options.source,
		env: options.env ?? options.source.env,
		failureText: options.failureText ?? ((error) => messageOf(error)),
	};

	for (;;) {
		const loaded = loadPanel(deps.source);
		if (!loaded.ok) {
			ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
			return;
		}

		const rows = instanceRows(deps.source, loaded.config, loaded.service);
		const title = `${PANEL_TITLE}（${deps.source.configPath}）`;
		const choices = [...rows.map((row) => row.label), PANEL_CHOICES.create, PANEL_CHOICES.exit];
		const choice = await ctx.ui.select(title, choices);
		if (choice === undefined || choice === PANEL_CHOICES.exit) return;
		if (choice === PANEL_CHOICES.create) {
			await createInstance(ctx, deps);
			continue;
		}

		const row = rows.find((item) => item.label === choice);
		if (row) await manageInstance(ctx, deps, row.id);
	}
}

function rowLabel(source: PanelSource, instance: ResolvedInstance, service?: PanelService): string {
	const parts: string[] = [instance.id, instance.preset.id, instance.mode, stateOf(instance)];

	const masked = instance.keys.map(maskedKey);
	if (masked.length > 0) parts.push(`凭证 ${masked.join(", ")}`);

	const cooling = service?.poolState(instance.id).filter((state) => state.cooling) ?? [];
	if (cooling.length > 0) {
		const seconds = Math.max(...cooling.map((state) => state.cooldownSecondsLeft));
		parts.push(`冷却中 ${seconds}s`);
	}

	const lastError = source.lastFailure(instance.id);
	if (lastError) parts.push(`上次错误 ${clip(lastError, 40)}`);

	return parts.join(" · ");
}

/** 状态词：已禁用、已配置、未配置（附上警告里的变量名）。 */
function stateOf(instance: ResolvedInstance): string {
	if (!instance.enabled) return "已禁用";
	if (callableInstance(instance)) return "已配置";
	const reason = instance.warnings.join("；");
	return reason ? `未配置（${reason}）` : "未配置";
}

async function manageInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const action = await ctx.ui.select(`实例 ${id}`, [
		PANEL_CHOICES.edit,
		PANEL_CHOICES.test,
		PANEL_CHOICES.remove,
		PANEL_CHOICES.back,
	]);
	if (action === PANEL_CHOICES.edit) await editInstance(ctx, deps, id);
	else if (action === PANEL_CHOICES.test) await testInstance(ctx, deps, id);
	else if (action === PANEL_CHOICES.remove) await removeInstance(ctx, deps, id);
}

/** 三步新建：供应商 → 接入模式 → 凭据与相关字段。 */
async function createInstance(ctx: ExtensionCommandContext, deps: Deps): Promise<void> {
	const presetId = await choosePreset(ctx);
	if (presetId === undefined) return;

	const mode = await chooseMode(ctx);
	if (mode === undefined) return;

	const preset = PRESETS[presetId];
	const id = (await ctx.ui.input(
		`实例 id（${presetId}）`,
		suggestId(presetId, instanceIds(deps.source)),
	))?.trim();
	if (!id) return;

	const credentials = await ctx.ui.input(
		"凭证（逗号分隔，支持 ${VAR}；留空表示匿名或稍后填写）",
		KEY_PLACEHOLDER[presetId],
	);
	if (credentials === undefined) return;

	let baseUrl: string | undefined;
	if (mode !== "sdk") {
		baseUrl = (await ctx.ui.input("baseUrl（pool / proxy 必填）", preset.baseUrl))?.trim();
		if (!baseUrl) return;
	}

	let accountId: string | undefined;
	if (preset.requiresAccountId) {
		accountId = (await ctx.ui.input(`accountId（${presetId}，可留空）`, ""))?.trim();
	}

	const draft: Record<string, unknown> = { id, preset: presetId, mode, keys: splitKeys(credentials) };
	if (baseUrl) draft.baseUrl = baseUrl;
	if (accountId) draft.accountId = accountId;

	const result = write(deps, (file) => {
		instanceList(file).push(draft);
	});
	if (!result.ok) {
		ctx.ui.notify(`未写入：${result.error}。原文件未改动。`, "error");
		return;
	}

	const created = result.config.instances.find((instance) => instance.id === id);
	ctx.ui.notify(createdSummary(created), "info");
}

async function editInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const loaded = loadPanel(deps.source);
	if (!loaded.ok) {
		ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
		return;
	}
	const instance = loaded.config.instances.find((item) => item.id === id);
	if (instance === undefined) return;

	const masked = instance.keys.map(maskedKey).join(", ") || "无";
	const fields = [
		PANEL_CHOICES.keys,
		PANEL_CHOICES.baseUrl,
		...(instance.preset.requiresAccountId ? [PANEL_CHOICES.accountId] : []),
		...(instance.preset.id === "xai" ? [PANEL_CHOICES.xSearch] : []),
		PANEL_CHOICES.enabled,
		PANEL_CHOICES.back,
	];
	const field = await ctx.ui.select(`实例 ${id} · 凭证 ${masked}`, fields);
	if (field === undefined || field === PANEL_CHOICES.back) return;

	if (field === PANEL_CHOICES.keys) {
		const text = await ctx.ui.input(
			`新凭证（当前 ${masked}，留空表示清空）`,
			KEY_PLACEHOLDER[instance.preset.id],
		);
		if (text === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的凭证`, (file) => {
			rawInstance(file, id).keys = splitKeys(text);
		});
		return;
	}

	if (field === PANEL_CHOICES.baseUrl) {
		const text = await ctx.ui.input("新 baseUrl（留空恢复供应商默认地址）", instance.baseUrl);
		if (text === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的 baseUrl`, (file) => {
			const raw = rawInstance(file, id);
			const value = text.trim();
			if (value) raw.baseUrl = value;
			else delete raw.baseUrl;
		});
		return;
	}

	if (field === PANEL_CHOICES.accountId) {
		const text = await ctx.ui.input("新 accountId（留空表示待回填）", instance.accountId ?? "${CF_ACCOUNT_ID}");
		if (text === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的 accountId`, (file) => {
			const raw = rawInstance(file, id);
			const value = text.trim();
			if (value) raw.accountId = value;
			else delete raw.accountId;
		});
		return;
	}

	if (field === PANEL_CHOICES.xSearch) {
		const current = instance.xSearch ? "开启" : "关闭";
		const choice = await ctx.ui.select(`实例 ${id} x_search 当前${current}`, [
			PANEL_CHOICES.xSearchOn,
			PANEL_CHOICES.xSearchOff,
		]);
		if (choice === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的 x_search 开关`, (file) => {
			rawInstance(file, id).xSearch = choice === PANEL_CHOICES.xSearchOn;
		});
	}

	if (field === PANEL_CHOICES.enabled) {
		const current = instance.enabled ? "已启用" : "已禁用";
		const choice = await ctx.ui.select(`实例 ${id} 当前${current}`, [
			PANEL_CHOICES.enable,
			PANEL_CHOICES.disable,
		]);
		if (choice === undefined) return;
		commit(ctx, deps, `已更新 ${id} 的启用状态`, (file) => {
			rawInstance(file, id).enabled = choice === PANEL_CHOICES.enable;
		});
	}
}

async function removeInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const confirmed = await ctx.ui.confirm(
		`删除实例 ${id}?`,
		"会从配置里移除该实例，以及它在搜索链、抓取链上的引用。",
	);
	if (!confirmed) return;

	const result = write(deps, (file) => removeInstanceFrom(file, id));
	if (!result.ok) {
		ctx.ui.notify(`未写入：${result.error}。原文件未改动。`, "error");
		return;
	}
	const remaining = result.config.instances.length;
	ctx.ui.notify(remaining === 0 ? `已删除 ${id}，配置里没有实例了` : `已删除 ${id}`, "info");
}

async function testInstance(ctx: ExtensionCommandContext, deps: Deps, id: string): Promise<void> {
	const loaded = loadPanel(deps.source);
	if (!loaded.ok) {
		ctx.ui.notify(`读取配置失败：${loaded.error}`, "error");
		return;
	}
	const instance = loaded.config.instances.find((item) => item.id === id);
	if (instance === undefined) return;

	if (!callableInstance(instance)) {
		const reason = instance.warnings.join("；") || "已禁用";
		ctx.ui.notify(`无法测试 ${id}：${reason}`, "warning");
		return;
	}

	const started = Date.now();
	try {
		const response = await deps.source.snapshot().service.search({
			query: TEST_QUERY,
			limit: 3,
			instance: id,
		});
		deps.source.clearFailure(id);
		const degraded = response.degraded ? "，已降级" : "";
		const lines = [
			`连接正常：${response.instance}（${response.providerUsed}）`,
			`返回 ${response.results.length} 条，耗时 ${formatDuration(Date.now() - started)}${degraded}`,
		];
		ctx.ui.notify(lines.join("\n"), "info");
	} catch (error) {
		deps.source.recordFailure(id, messageOf(error));
		ctx.ui.notify(`连接失败：${deps.failureText(error, deps.source.configPath)}`, "error");
	}
}

function loadPanel(source: PanelSource): PanelState {
	try {
		const { config, service } = source.snapshot();
		return { ok: true, config, service };
	} catch (error) {
		return { ok: false, error: messageOf(error) };
	}
}

/** 复用 ConfigStore 的原子写、JSONC 保留与并发保护；失败时原文件不被改动。 */
function write(deps: Deps, mutate: (file: ConfigFile) => void): WriteResult {
	try {
		const config = deps.source.store.update(mutate, deps.env);
		deps.source.reload();
		return { ok: true, config };
	} catch (error) {
		return { ok: false, error: messageOf(error) };
	}
}

/** 写入后给出结果；非法输入或写入失败时说明原文件未改动。 */
function commit(
	ctx: ExtensionCommandContext,
	deps: Deps,
	done: string,
	mutate: (file: ConfigFile) => void,
): void {
	const result = write(deps, mutate);
	if (!result.ok) {
		ctx.ui.notify(`未写入：${result.error}。原文件未改动。`, "error");
		return;
	}
	ctx.ui.notify(done, "info");
}

/** 新建后的提示：缺什么就提示变量名，不把未配置当成失败。 */
function createdSummary(instance: ResolvedInstance | undefined): string {
	if (!instance) return "已写入配置";
	if (callableInstance(instance)) return `已创建 ${instance.id}，可以调用`;
	const reason = instance.warnings.join("；") || "凭证待填写";
	return `已创建 ${instance.id}。${reason}`;
}

async function choosePreset(ctx: ExtensionCommandContext): Promise<PresetId | undefined> {
	const ids = Object.keys(PRESETS);
	const choice = await ctx.ui.select("供应商", ids);
	return choice !== undefined && isPresetId(choice) ? choice : undefined;
}

async function chooseMode(ctx: ExtensionCommandContext): Promise<InstanceMode | undefined> {
	const choice = await ctx.ui.select(
		"接入模式（sdk 直连官方；pool 上游密钥池需 baseUrl；proxy 自定义代理需 baseUrl）",
		[...MODES],
	);
	const mode = MODES.find((item) => item === choice);
	return mode;
}

/** 建议的实例 id：供应商名加序号，跳过已占用的。 */
function suggestId(presetId: PresetId, used: readonly string[]): string {
	const taken = new Set(used);
	let index = 1;
	while (taken.has(`${presetId}-${index}`)) index += 1;
	return `${presetId}-${index}`;
}

function instanceIds(source: PanelSource): string[] {
	const loaded = loadPanel(source);
	return loaded.ok ? loaded.config.instances.map((instance) => instance.id) : [];
}

/** 凭证输入：逗号、空格或换行分隔。 */
function splitKeys(text: string): string[] {
	return text
		.split(/[\s,]+/)
		.map((item) => item.trim())
		.filter(Boolean);
}

/** instances 数组；字段存在但不是数组时报错，避免覆盖用户数据。 */
function instanceList(file: ConfigFile): unknown[] {
	if (file.instances === undefined) file.instances = [];
	if (!Array.isArray(file.instances)) throw new Error("instances 必须是数组");
	return file.instances;
}

function rawInstance(file: ConfigFile, id: string): Record<string, unknown> {
	const found = instanceList(file).find((item) => isRecord(item) && item.id === id);
	if (!isRecord(found)) throw new Error(`实例不存在：${id}`);
	return found;
}

/** 删实例并清理显式链里的引用；删到空时保留合法的空配置。 */
function removeInstanceFrom(file: ConfigFile, id: string): void {
	const list = instanceList(file);
	const index = list.findIndex((item) => isRecord(item) && item.id === id);
	if (index < 0) throw new Error(`实例不存在：${id}`);
	list.splice(index, 1);
	for (const field of ["defaultChain", "fetchChain"] as const) {
		const chain = file[field];
		if (Array.isArray(chain)) file[field] = chain.filter((item) => item !== id);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function clip(text: string, limit: number): string {
	return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/** 秒级与毫秒级的时长写法。 */
function formatDuration(elapsedMs: number): string {
	return elapsedMs < 1_000 ? `${elapsedMs} ms` : `${(elapsedMs / 1_000).toFixed(1)} s`;
}
