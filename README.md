# pi-auto-web-search

[English](./README_EN.md) | 中文

pi 编码代理的搜索扩展，注册 `web-search`、`web-fetch` 和 `/search`。

## 功能

| 功能 | 支持 |
| --- | --- |
| 多供应商搜索 | 支持 |
| 搜索链与抓取链 | 支持 |
| 凭证池、冷却与故障切换 | 支持 |
| 直连、池、代理模式 | 支持 |
| JSONC 配置与环境变量 | 支持 |
| TUI 设置面板 | 支持 |
| Cloudflare OAuth PKCE | 支持 |

## 供应商

| 供应商 | 预制板 | `web-search` | `web-fetch` | 备注 |
| --- | --- | --- | --- | --- |
| Exa | `exa` | 支持 | 支持 | `/search`、`/contents` |
| Firecrawl | `firecrawl` | 支持 | 支持 | `/v2/search`、`/v2/scrape` |
| AnySearch | `anysearch` | 支持 | 支持 | 可匿名调用 |
| Tencent Yuanbao | `tencent` | 支持 | 不支持 | SearchPro；10/20 条档位 |
| Tavily | `tavily` | 支持 | 支持 | `/search`、`/extract` |
| Cloudflare | `cloudflare` | 支持 | 支持 | Web Search、Browser Rendering |
| DeepSeek | `deepseek` | 支持 | 支持 | Search、Fetch |
| xAI | `xai` | 支持 | 不支持 | Responses API 的 `web_search` |

`web-fetch` 支持 `markdown` 和 `text`。xAI 使用 Responses API 的 `web_search`，实例设置 `xSearch: true` 时固定追加 `x_search`，与 `quality` 无关。

## 安装

```bash
pi install npm:pi-auto-web-search
```

或从 git 安装：

```bash
pi install git:github.com/piexian/pi-auto-web-search
```

本地开发或直接加载：

```bash
pi install ./pi-auto-web-search
pi -e .
```

运行环境要求 Node.js `>=22.19.0` 和 pi coding agent。

## 配置

默认配置文件：`~/.pi/agent/search.json`。使用 `PI_SEARCH_CONFIG` 可指定其他路径。配置使用 JSONC，注释、BOM 和换行符会保留。

最小匿名配置：

```json
{
  "instances": [
    { "id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": [] }
  ]
}
```

带凭证的实例使用环境变量：

```json
{
  "instances": [
    { "id": "tavily", "preset": "tavily", "mode": "sdk", "keys": ["${TAVILY_API_KEY}"] },
    { "id": "xai", "preset": "xai", "mode": "sdk", "keys": ["${XAI_API_KEY}"], "model": "grok-4.7" },
    {
      "id": "tencent",
      "preset": "tencent",
      "mode": "sdk",
      "keys": ["${TENCENTCLOUD_SECRET_ID}:${TENCENTCLOUD_SECRET_KEY}"],
      "token": "${TENCENTCLOUD_SESSION_TOKEN}"
    },
    {
      "id": "cloudflare",
      "preset": "cloudflare",
      "mode": "sdk",
      "keys": ["${CF_API_TOKEN}"],
      "accountId": "${CF_ACCOUNT_ID}"
    }
  ]
}
```

腾讯云的 `keys` 必须是 `SecretId:SecretKey`；临时凭证可使用 `token`。凭证缺失时实例会标记为未配置。

`mode` 可选 `sdk`、`pool`、`proxy`。`pool` 和 `proxy` 需要配置 `baseUrl`。可以用 `defaultChain` 和 `fetchChain` 指定链顺序，也可以设置 `limits`、`failover`、`priority`、`concurrency`、`cooldownSeconds` 和 `enabled`。xAI 实例可用 `xSearch: true` 固定启用 `x_search`，默认 `false`。

## 工具参数

### `web-search`

| 参数 | 说明 |
| --- | --- |
| `query` | 必填，搜索关键词 |
| `instance` | 指定实例 |
| `chain` | 临时指定实例顺序 |
| `limit` | 1–20，默认 10 |
| `domains` | 域名白名单 |
| `excludeDomains` | 域名黑名单 |
| `freshness` | `day`、`week`、`month`、`year` |
| `contents` | `none`、`summary`、`markdown` |
| `answer` | 请求供应商整理答案 |
| `quality` | `basic`、`advanced`、`deep`，默认 `basic`；各供应商按自身字段映射 |
| `sourceMode` | `public`、`authoritative`、`mixed`，默认不传；腾讯映射官方 `Mode`，其余供应商没有原生字段 |
| `topic` | `general`、`news`，默认不传；`news` 映射各供应商的新闻入口 |
| `country` | ISO 3166-1 alpha-2 两字母代码，默认不传；只做结果地区偏好，不做硬地域过滤 |

质量档位映射：

| `quality` | Exa `type` | Tavily `search_depth` | xAI `reasoning.effort` |
| --- | --- | --- | --- |
| `basic` | `lite` | `basic` | `low` |
| `advanced` | `auto` | `advanced` | `medium` |
| `deep` | `deep` | `advanced` | `high` |

Firecrawl、DeepSeek、Cloudflare、AnySearch、Tencent 没有质量字段，请求不带该参数；`advanced` 与 `deep` 会在 `notes` 里说明降级。Exa 的 `lite` 不接受 `contents.maxAgeHours`，请求正文时省掉 `type` 并按 `auto` 请求，同样写入 `notes`。

信源范围映射：

| `sourceMode` | Tencent `Mode` |
| --- | --- |
| 不传 | `0` |
| `public` | `0` |
| `authoritative` | `1` |
| `mixed` | `2` |

腾讯按官方语义映射 `Mode`：`0` 公开网页、`1` 优质权威垂直信源、`2` 混合，不传时仍请求 `0`。其余供应商没有信源范围字段，请求不带该参数，结果照常返回并在 `notes` 说明降级；xAI 把信源范围写进提示词作为软约束，不写 `notes`。

主题映射：

| `topic` | Tavily `topic` | Exa `category` | Firecrawl `sources` | Tencent `Industry` |
| --- | --- | --- | --- | --- |
| 不传 | 不带 | 不带 | `["web"]` | 不带 |
| `general` | 不带 | 不带 | `["web"]` | 不带 |
| `news` | `news` | `news` | `["news"]` | `news` |

`general` 与不传等价，各供应商都按自己的默认主题请求，不额外发字段。Firecrawl 的 `news` 源把结果放在 `data.news`，摘要取 `snippet`，时间取 `date`。DeepSeek、Cloudflare、AnySearch 没有主题字段，请求不带该参数也不改 `query`，`news` 在 `notes` 说明降级；xAI 把新闻主题写进提示词作为软约束，不写 `notes`。

地区映射：

| `country` | Exa `userLocation` | Firecrawl `country` | Tavily `country` |
| --- | --- | --- | --- |
| 不传 | 不带 | 不带 | 不带 |
| `JP` | `{ "country": "JP" }` | `JP` | 不带，只接受国家全名 |

`country` 统一按 ISO 3166-1 alpha-2 校验并规范为大写，非法值直接拒绝、不发请求。它只表达结果地区偏好：Exa 的 `userLocation.country` 本地化结果，Firecrawl 的 `country` 做地域加权，都不构成硬地域过滤；Exa 的 `lite` 也接受 `userLocation`。Tavily 的 `country` 只接受国家全名枚举（如 `united states`）且仅在 `topic=general` 生效，因此不发该字段，在 `notes` 说明降级。DeepSeek、Cloudflare、AnySearch、腾讯没有地区字段，请求不带该参数也不改 `query`，在 `notes` 说明降级；xAI 把地区写进提示词作为软约束，不写 `notes`。

### 实时正文

正文默认按实时抓取，缓存年龄不开放成工具参数。Tavily 固定发送 `max_age_hours: 0`；Exa 请求正文时固定发送 `contents.maxAgeHours: 0`，`/contents` 抓取同样如此；Firecrawl 的搜索 `scrapeOptions` 与单页 `scrape` 都固定发送 `maxAge: 0`（毫秒，官方默认缓存 2 天）。xAI 没有发布时间字段，`freshness` 和优先当前来源的要求都写进提示词，不跳过实例也不写 `notes`。

### `web-fetch`

| 参数 | 说明 |
| --- | --- |
| `url` | 必填，HTTP(S) 地址 |
| `format` | `markdown` 或 `text`，默认 `markdown` |
| `instance` | 指定实例 |

正文超过 12000 个字符时会截断并附加说明。

## 输出

两个工具都返回 `content`、`details` 与 `structuredContent`。`structuredContent` 里的 `instance` 与 `providerUsed` 是实际响应的实例与供应商，搜索的每条结果同样带这两个字段；`details` 供 TUI 摘要使用，显示实例与供应商；`degraded` 表示链上换过实例，`notes` 记录参数降级的原因。

失败时返回 `isError`：文本以“尝试链”列出每次尝试的实例、供应商与错误分类，`structuredContent` 给出 `error`、按顺序排列的 `attempts`（`instance`、`provider`、`code`、`status`、`message`）与未尝试的 `unattempted`（`instance`、`provider`）。配置或参数错误没有发出请求，`attempts` 为空且不编造供应商；请求取消只报“请求已取消”，不计入尝试链。

## 命令

```text
/search               打开设置面板
/search status        查看实例状态和搜索、抓取链
/search test [实例]   发起一次真实请求
```

## 文件

| 文件 | 用途 |
| --- | --- |
| `~/.pi/agent/search.json` | 搜索配置 |
| `PI_SEARCH_CONFIG` | 覆盖配置路径 |
| `~/.pi/agent/search-oauth.json` | Cloudflare OAuth 令牌，权限 0600 |

## 检查

```bash
npm ci
npm run check
npm test
npm run pack:check
```

## 许可证

MIT
