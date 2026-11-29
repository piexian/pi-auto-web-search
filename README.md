# pi-auto-web-search

pi 编码代理的搜索扩展：`web-search` 与 `web-fetch` 两个工具，多供应商、多实例，可直连、走池或走反向代理。

## 安装

```bash
pi install npm:pi-auto-web-search   # 首次 npm 发布后可用
pi install ./pi-auto-web-search     # 本地目录
pi -e .                             # 只在本次启动加载
```

`package.json` 的 `pi.extensions: ["./extensions"]` 让 pi 加载 `extensions/web-search.ts`，该文件注册两个工具与 `/search` 命令。运行期依赖只有 `comment-json`，宿主提供的 `pi-coding-agent`、`pi-tui`、`typebox` 声明为 peer 依赖。

## 配置

配置文件默认 `~/.pi/agent/search.json`，`PI_SEARCH_CONFIG` 覆盖路径。JSONC 支持注释，写入时注释、BOM 与换行符都保留。

AnySearch 免凭据，最小配置如下：

```json
{
  "instances": [
    { "id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": [] }
  ]
}
```

带凭据的供应商用 `${VAR}` 引用环境变量；变量缺失时实例标记为未配置，提示里给出变量名：

```json
{
  "instances": [
    { "id": "tavily", "preset": "tavily", "mode": "sdk", "keys": ["${TAVILY_API_KEY}"] },
    { "id": "exa", "preset": "exa", "mode": "sdk", "keys": ["${EXA_API_KEY}"] },
    { "id": "fc", "preset": "firecrawl", "mode": "sdk", "keys": ["${FIRECRAWL_API_KEY}"] },
    { "id": "ds", "preset": "deepseek", "mode": "sdk", "keys": ["${DEEPSEEK_API_KEY}"] },
    { "id": "grok", "preset": "xai", "mode": "sdk", "keys": ["${XAI_API_KEY}"], "model": "grok-4.7" },
    { "id": "yuanbao", "preset": "tencent", "mode": "sdk", "keys": ["${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}"] },
    {
      "id": "cf",
      "preset": "cloudflare",
      "mode": "sdk",
      "keys": ["${CF_API_TOKEN}"],
      "accountId": "${CF_ACCOUNT_ID}"
    },
    {
      "id": "tavily-proxy",
      "preset": "tavily",
      "mode": "proxy",
      "baseUrl": "https://proxy.example.com",
      "keys": ["${PROXY_KEY}"]
    }
  ]
}
```

预制板共八个：`tavily`、`exa`、`firecrawl`、`deepseek`、`xai`、`cloudflare`、`anysearch`、`tencent`。`mode` 三选一：`sdk` 用官方地址，`pool` 与 `proxy` 走反向代理并必须写 `baseUrl`。`xai` 与 `tencent` 只提供搜索。

`tencent` 用腾讯云 API 密钥，一条 `keys` 项写成 `SecretId:SecretKey`，通常引用两个环境变量：`"keys": ["${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}"]`。临时凭证再加实例级 `token`，例如 `"token": "${TENCENTCLOUD_SESSION_TOKEN}"`；token 只放进 `X-TC-Token` 请求头，不写日志与错误。

可选字段：顶层 `defaultChain` / `fetchChain` 显式指定实例顺序，`limits`（`maxResults`、`maxPages`、`timeoutMs`、`crawlTimeoutMs`），`failover`（`enabled`、`on`、`stopOn`、`maxAttempts`、`retrySameInstance`），`userAgent`；实例级 `priority`、`concurrency`、`cooldownSeconds`、`enabled`、`failover`、`auth`、`paths`。不写链时按优先级排：搜索 `exa` → `firecrawl` → `anysearch` → `tencent` → `tavily` → `deepseek` → `xai`，抓取 `exa` → `cloudflare` → `firecrawl` → `anysearch` → `tavily` → `deepseek`。

文件位置：

- 配置：`~/.pi/agent/search.json`，或 `PI_SEARCH_CONFIG` 指向的路径
- 供应商凭据：配置里的 `keys`，通常引用环境变量
- Cloudflare OAuth 令牌：`~/.pi/agent/search-oauth.json`，权限 0600

## 工具参数

`web-search`：

- `query`（必填）搜索关键词
- `instance` 指定实例，跳过默认链
- `chain` 临时覆盖实例顺序
- `limit` 结果条数，1 到 20，默认 10
- `domains` / `excludeDomains` 域名白名单 / 黑名单
- `freshness` 取 `day`、`week`、`month`、`year`
- `contents` 取 `none`、`summary`、`markdown`
- `answer` 同时返回整理后的答案，部分供应商支持

`web-fetch`：`url` 必填；`format` 取 `markdown`（默认）或 `text`；`instance` 指定实例。正文超过 12000 字符截断并标注。

供应商无法兑现的参数会让该实例被跳过，不会静默降级。

## /search

```text
/search               打开面板：实例列表、新建、编辑、删除、测试连接
/search status        打印实例状态与两条链
/search test [实例]   发一次真实请求
```

面板只在交互式终端可用，非交互环境下退回 `status` 输出。

## 当前限制

- `web-fetch` 只提供 markdown 与 text；`schema` 的 JSON 抓取尚未实现。
- `xai` 只有搜索接口，不进抓取链。
- `tencent` 只有 SearchPro 搜索接口，按 10 条或 20 条档位返回，超出档位的部分由结果条数截断；`domains` 只能给一个，`excludeDomains` 最多 5 个且不能与 `domains` 同时给，不支持 `answer` 与 `contents=markdown`。
- 本地校验覆盖 `npm run check`、`npm test`、`npm run pack:check`。CI 与发布工作流已提交但尚未在 GitHub 上跑过，npm 首次发布前需要在 npm 包设置里配置 Trusted Publisher。

## English

Search extension for the pi coding agent: a `web-search` and a `web-fetch` tool with multiple providers and instances, direct or through a proxy.

Install with `pi install npm:pi-auto-web-search` once published, `pi install ./pi-auto-web-search` from a local checkout, or `pi -e .` for one run. The `pi.extensions` field loads `extensions/web-search.ts`, which registers both tools and the `/search` command.

Configuration lives in `~/.pi/agent/search.json` (JSONC, comments survive writes); `PI_SEARCH_CONFIG` overrides the path. AnySearch needs no credentials:

```json
{
  "instances": [
    { "id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": [] }
  ]
}
```

For the other providers add instances with `"keys": ["${TAVILY_API_KEY}"]` style references — presets are `tavily`, `exa`, `firecrawl`, `deepseek`, `xai`, `cloudflare`, `anysearch`, `tencent`, and `mode` is `sdk`, `pool`, or `proxy` (the last two require `baseUrl`). `tencent` takes one `keys` entry written as `SecretId:SecretKey`, usually `"${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}"`, plus an optional `token` field such as `"${TENCENTCLOUD_SESSION_TOKEN}"` for temporary credentials. Cloudflare OAuth tokens are stored in `~/.pi/agent/search-oauth.json` with mode 0600.

`web-search` takes `query` plus optional `instance`, `chain`, `limit`, `domains`, `excludeDomains`, `freshness`, `contents`, `answer`. `web-fetch` takes `url` plus optional `format` (`markdown` or `text`) and `instance`, and truncates bodies above 12000 characters. `/search` opens the settings panel, `/search status` prints instance state and both chains, `/search test [instance]` sends one real request.

Bodies are markdown or text only and `schema` is not implemented yet; `xai` and `tencent` have no fetch endpoint. Local checks are `npm run check`, `npm test`, and `npm run pack:check`. The CI and publish workflows are committed but have not run on GitHub yet.

## License

MIT
