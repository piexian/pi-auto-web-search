# pi-auto-web-search

[English](./README_EN.md) | 中文

面向 pi 编码代理的多供应商联网搜索、网页抓取与站点地图扩展，注册 `web-search`、`web-fetch`、`web-map` 工具与 `/search` 配置命令。

支持把多家搜索与抓取服务接成统一入口：请求失败时自动切换到下一个实例，单个实例支持多 Key 轮换与冷却，既可以直连官方 API，也可以接入自建中转或代理。

## 核心能力

| 能力 | 说明 |
| --- | --- |
| 统一搜索、抓取与站点地图 | 提供 `web-search`（联网搜索）、`web-fetch`（单页正文提取，支持 Markdown、纯文本、html、json 与 links）和 `web-map`（遍历站点发现 URL） |
| 多实例自动故障切换 | 默认遇到限流、额度不足、认证、网络、服务端、超时、上游 4xx 或 HTTP 200 业务失败时自动切换到下一实例；只有本地参数校验错误与用户取消（`aborted`）默认停止切换 |
| 多 Key 轮换与冷却 | 单实例可配置多个 API Key，收到 `Retry-After` 重试头或鉴权/额度/限流错误时自动冷却并切换；全部 Key 冷却后暂时跳过该供应商且不计入 `maxAttempts`，支持全局或单实例设为 `0` 关闭冷却 |
| 多种接入方式 | 支持直连官方（`sdk`）、上游密钥池网关（`pool`）和自定义代理转发（`proxy`） |
| 实时正文策略 | 搜索和抓取正文默认优先获取最新页面内容，避免返回过时缓存 |
| JSONC 配置与面板 | 使用 `~/.pi/agent/search.json`（保留注释与 `${VAR}` 环境变量），并提供分类式 `/search` TUI 面板（供应商管理、搜索/抓取优先级可视化排序、全局策略配置） |
| Cloudflare OAuth | 支持 Cloudflare 授权码 + PKCE 登录、自动刷新与登出撤销，令牌文件权限 `0600` |

## 支持的供应商

| 供应商 | `preset` 值 | `web-search` | `web-fetch` | `web-map` | 说明 |
| --- | --- | --- | --- | --- | --- |
| Exa | `exa` | 支持 | 支持 | 不支持 | 支持搜索质量档位、新闻分类、地区偏好与实时正文提取 |
| Firecrawl | `firecrawl` | 支持 | 支持 | 支持 | 支持网页与新闻搜索、地区偏好、实时单页抓取与站点地图 |
| AnySearch | `anysearch` | 支持 | 支持 | 不支持 | 可免 Key 匿名调用，适合快速上手或兜底 |
| 百度 AI Search | `baidu` | 支持 | 支持 | 不支持 | 百度千帆 AI Search，Bearer API Key，支持域名与 freshness、72 字符查询限制、block_websites 最多 20 个 |
| 腾讯云元宝搜索 | `tencent` | 支持 | 不支持 | 不支持 | SearchPro 服务 API KEY（Bearer）模式，默认单密钥每自然月限额 2000 次，支持信源范围（`sourceMode`）与 10/20 条档位 |
| 智谱 | `zhipu` | 支持 | 支持 | 不支持 | Web Search 与 Reader；Reader 返回 Markdown 或原生 text |
| Tavily | `tavily` | 支持 | 支持 | 支持 | 支持搜索深度、新闻主题、实时正文提取与站点地图 |
| Cloudflare | `cloudflare` | 支持 | 支持 | 不支持 | Web Search 与 Browser Rendering，支持 API Token 或 OAuth 登录 |
| DeepSeek | `deepseek` | 支持 | 支持 | 不支持 | 支持官方 Search 与 Fetch 接口 |
| Kimi | `kimi` | 支持 | 支持 | 不支持 | Moonshot Search Pro，支持站点与时间范围搜索，Fetch 返回 Markdown |
| xAI | `xai` | 支持 | 不支持 | 不支持 | 基于 Responses API `web_search`，实例配置 `xSearch: true` 时固定附加 `x_search` |

`web-fetch` 的正文输出上限为 12,000 字符（按 JavaScript 字符串长度计算）。`markdown`、`text`、`html` 超限时返回带截断提示的预览；`json` 和 `links` 只返回完整结果，序列化后超限会报本地输出错误，不重试或切换供应商。

## 安装

```bash
pi install npm:pi-auto-web-search
```

或从 GitHub 安装：

```bash
pi install git:github.com/piexian/pi-auto-web-search
```

本地开发或临时加载：

```bash
pi install ./pi-auto-web-search
pi -e .
```

运行环境要求 Node.js `>=22.19.0` 和 pi coding agent。

## 配置

默认配置文件路径为 `~/.pi/agent/search.json`，可通过环境变量 `PI_SEARCH_CONFIG` 指定其他路径。文件按 JSONC 解析，保存时保留注释、BOM 和原有换行符。

首次使用且配置文件尚不存在时，插件会默认内置匿名 `anysearch` 实例（`priority: 999`）并直接显示在 `/search` 实例列表中，用于开箱体验和在自配供应商之后兜底；只要你从配置或面板中移除了 `anysearch`，插件就不会再隐式用它兜底。

### 最小配置（免 Key 体验）

```jsonc
{
  "instances": [
    { "id": "anysearch", "preset": "anysearch", "mode": "sdk", "keys": [] }
  ]
}
```

### 多供应商配置示例

```jsonc
{
  "instances": [
    { "id": "tavily", "preset": "tavily", "mode": "sdk", "keys": ["${TAVILY_API_KEY}"] },
    { "id": "xai", "preset": "xai", "mode": "sdk", "keys": ["${XAI_API_KEY}"], "model": "grok-4.7" },
    { "id": "tencent", "preset": "tencent", "mode": "sdk", "keys": ["${TENCENTCLOUD_WSA_APIKEY}"] },
    { "id": "zhipu", "preset": "zhipu", "mode": "sdk", "keys": ["${ZHIPU_API_KEY}"] },
    { "id": "kimi", "preset": "kimi", "mode": "sdk", "keys": ["${MOONSHOT_API_KEY}"] },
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

- **接入模式（`mode`）**：
  - `sdk`：直连供应商官方地址，插件本地负责多 Key 轮换与冷却（支持在 `/search` 面板新建与编辑时添加或逐条移除多个 Key）。
  - `pool`：接入自带 Key 池的上游中转网关（需填写 `baseUrl`），插件侧只发一把网关 Key，轮换交给上游。
  - `proxy`：通过自定义代理转发请求（需填写 `baseUrl`），仍由插件本地做多 Key 轮换与冷却（支持添加或逐条移除多个 Key）。
- **`baseUrl` 填写层级**：只需填到域名或反代前缀（例如 `https://proxy.example.com`），不要包含 `/search`、`/extract`、`/responses` 等具体接口路径；结尾的 `/v1`、`/v2`、`/v4` 版本段会自动归一化处理。Cloudflare 可填到 `/client` 或 `/client/v4`。
- **凭证与环境变量**：腾讯云元宝搜索采用服务 API KEY 兼容模式（`api.wsa.cloud.tencent.com/SearchPro`，在控制台「概览 > 服务 API KEY 方式」创建 `sk-...` 密钥，推荐使用 `${TENCENTCLOUD_WSA_APIKEY}`）。没有可用凭据的实例会标为“未配置”并跳过。
- **百度 AI Search**：使用百度千帆 AI Search 的 Bearer API Key（推荐 `${BAIDU_API_KEY}`），默认调用 `qianfan.baidubce.com` 的搜索与抓取接口；支持域名过滤、`freshness` 四种时间范围，`web-fetch` 仅支持 `markdown` 与 `text`。
- **智谱**：使用智谱 API Key（推荐 `${ZHIPU_API_KEY}`），默认 `baseUrl` 为 `https://open.bigmodel.cn`；Reader 支持 `markdown` 和原生 `text`，固定使用 `no_cache: true`。
- **Kimi 凭证**：使用 Moonshot API Key（推荐 `${MOONSHOT_API_KEY}`），直连 `api.moonshot.cn` 的 Search Pro 与 Fetch 接口。
- **Cloudflare OAuth**：只有启用、使用 `bearer` 且没有配置静态 `keys` 的 Cloudflare `sdk` 实例才使用 OAuth；静态凭据失效时不会改用 OAuth。每个实例独立登录、刷新和退出，实例名不能与已有 OAuth 凭据仅大小写不同。读取配置和测试连接不回填账号。
- **旧版授权**：`search-oauth.json` 只自动迁移给唯一且账号无冲突的合格实例。多个候选时，用 `/search migrate cloudflare <实例>` 指定一个；其他实例需独立登录。已有不同或损坏的目标凭据不会被覆盖。未迁移的授权可用 `/search logout cloudflare @legacy` 撤销。
- **Cloudflare 账号**：登录只回填当前实例。自动回填的 `accountId` 会随重新登录切号更新；旧配置里没有 `oauthBackfilledAccountId` 标记的字面值和 `${VAR}` 始终按手工绑定处理。在面板手工设置账号会清除标记。未绑定时使用令牌账号；显式账号变量未设置时，只能使用不含 `{accountId}` 的自定义端点。
- **按密钥调用次数限额（`keyQuota`）**：支持为任意实例配置 `{ "limit": 2000, "period": "month" }`，周期支持自然周期（`day`、`week`、`month`、`year`）与固定时长（`24h`、`7d`、`30d`、`2w` 等），用量以密钥 SHA-256 指纹持久化在配置同目录的 `search-usage.json`（权限 `0600`）。由于腾讯云元宝搜索属于后付费服务且超出免费额度不会自动停服，`tencent` 实例默认启用单密钥每自然月 `2000` 次硬拦截（可设为 `keyQuota: false` 关闭或在 `/search` 面板修改/校准）；单密钥达到上限后自动切换到池内下一把未满密钥，全部用满时直接停止发请求并触发故障切换。
- **多进程共用配额**：所有客户端都应升级，共用同一个本地 `search-usage.json`，并为同一密钥设置一致的周期。已有 v1 计数继续有效；同目录的 `search-usage.json.lock.sqlite` 只用于互斥，不保存用量，不要删除。锁竞争最多等待 1 秒，网络请求期间不持锁。请求发送前先持久预占；成功或超时保留计数，明确失败或取消退回。锁或台账不可用时停止请求；本地结算失败不会触发重发。
- **旧版进程与锁**：旧版 pi 进程不会识别新版锁。升级后，如果还有旧进程运行，请先重启它们，再并发写配置；新版代码不能强制旧进程参与这把锁。
- **核对与校准**：本地台账不是供应商账单。`/search` 的校准和清零只调整当前周期已确认的次数，不释放未结算预占。在途请求按实际结果结算；如果进程在结算前退出，遗留的预占会一直占用名额，直到周期结束。
- **高级选项**：可通过 `/search` 面板的「搜索优先级」「抓取优先级」直接可视化排序（写入 `defaultChain` / `fetchChain`），或在「全局配置」与单实例编辑页调整 `limits`、`failover`（含全局 `cooldownSeconds`、`retrySameInstance`、`maxAttempts` 与错误类切换开关）及实例级的 `priority`、`concurrency`、`cooldownSeconds`、`retrySameInstance`、`timeoutMs`、`failover` 与 `enabled`。将 `failover.cooldownSeconds` 或实例的 `cooldownSeconds` 设为 `0` 可关闭冷却。xAI 实例支持配置 `model`（默认 `grok-4.7`）以及 `xSearch: true` 固定启用 `x_search`（默认关闭，不受 `quality` 影响）。
- **尝试次数与冷却跳过**：`failover.maxAttempts` 默认省略，表示尝试完当前可用链；显式配置时需为正整数。因全部凭证冷却或本地配额用满而跳过的实例不计入 `maxAttempts`；若整条链所有候选均在冷却中，则按最早到期顺序兜底尝试。`limits.maxPages` 可保留在配置中，但三个工具均不使用它。

## 工具说明

三个工具默认使用你配置的有效链：搜索用搜索链，抓取和站点地图用抓取链。只有点名供应商时才传 `provider`（供应商的 `preset` 值）。工具只按原顺序尝试链上该供应商的可用实例，并遵守现有故障切换设置；如果没有实例支持本次请求，工具会直接报错，不发请求。

旧调用请移除 `instance` 和 `chain`，这两个输入都会被拒绝。要测试指定实例，请用 `/search test <实例ID>`。

### `web-search`

| 参数 | 说明 |
| --- | --- |
| `query` | 必填，搜索关键词 |
| `provider` | 可选，支持上表列出的供应商 |
| `limit` | 结果条数，范围 1–20，默认 10 |
| `domains` | 仅保留指定域名下的结果 |
| `excludeDomains` | 排除指定域名下的结果 |
| `freshness` | 时间范围：`day`、`week`、`month`、`year` |
| `contents` | 正文返回形式：`none`、`summary`、`markdown` |
| `answer` | 请求供应商附带整理后的答案（仅部分供应商支持） |
| `quality` | 搜索深度或推理档位：`basic`（默认）、`advanced`、`deep` |
| `sourceMode` | 信源范围：`public`、`authoritative`、`mixed`（默认不传） |
| `topic` | 搜索主题：`general`、`news`（默认不传） |
| `country` | 地区偏好，ISO 3166-1 alpha-2 两字母代码（如 `US`、`JP`），只影响排序偏置 |

#### 跨供应商参数映射

- **域名过滤**：Firecrawl、xAI 和腾讯云不支持同时使用 `domains` 和 `excludeDomains`；Kimi 只支持 `domains`，`excludeDomains` 会在请求前拒绝。xAI 每个列表最多 5 个域名，不会截断；腾讯云最多包含 1 个或排除 5 个。请求带有任一域名列表时，工具会跳过启用 `xSearch` 的 xAI 实例，因为 X 搜索不支持网站域名过滤；链内未启用 `xSearch` 的实例仍可用。
- **百度 AI Search 搜索限制**：`query` 最多 72 个字符，汉字按 2 个字符计算；`domains` 最多 100 个；`block_websites` 最多 20 个站点（由 `excludeDomains` 映射）；`day` 只查询当天，`week`、`month`、`year` 使用供应商原生 `search_recency_filter`。
- **智谱域名过滤**：只支持一个 `domains`，`excludeDomains` 会在发请求前拒绝；`freshness` 映射为官方时间范围，`quality`、`sourceMode`、`topic` 和 `country` 记录降级说明。
- **搜索正文**：`contents=markdown` 会跳过只返回网页摘要的 Cloudflare Web Search 和不提供网页正文的智谱 Web Search，不会额外发起抓取。以上硬条件都在发送请求前检查。

- **搜索质量（`quality`）**：

  | `quality` | Exa `type` | Tavily `search_depth` | xAI `reasoning.effort` |
  | --- | --- | --- | --- |
  | `basic` | `lite` | `basic` | `low` |
  | `advanced` | `auto` | `advanced` | `medium` |
  | `deep` | `deep` | `advanced` | `high` |

  Firecrawl、DeepSeek、Cloudflare、AnySearch、Kimi、腾讯云、百度 AI Search 与智谱没有原生质量参数，请求时不发送该字段，在 `advanced` / `deep` 下会在 `notes` 中注明降级。Exa `lite` 不支持同时指定实时正文参数，请求正文时自动按 `auto` 发起并在 `notes` 说明。

- **信源范围（`sourceMode`）**：腾讯云映射官方 `Mode`（不传或 `public` → `0` 公开网页、`authoritative` → `1` 权威垂直信源、`mixed` → `2` 混合）。其余供应商无原生字段，照常执行并在 `notes` 说明降级；xAI 将其写入提示词作为软约束，不额外写 `notes`。

- **搜索主题（`topic`）**：`general` 与不传等价；`news` 分别映射到 Tavily `topic: "news"`、Exa `category: "news"`、Firecrawl `sources: ["news"]`（解析 `data.news`）以及腾讯云 `Industry: "news"`。DeepSeek、Cloudflare、AnySearch、Kimi、百度 AI Search 在 `notes` 说明降级；xAI 走提示词软约束。

- **地区偏好（`country`）**：按 ISO 3166-1 alpha-2 校验并统一为大写，非法值直接拒绝且不发请求。原生映射到 Exa `userLocation.country` 与 Firecrawl `country`（两者均为排序偏置，非硬地域过滤）；Tavily 仅接受国家全名枚举，不发该字段并在 `notes` 说明降级；DeepSeek、Cloudflare、AnySearch、Kimi、腾讯云、百度 AI Search 在 `notes` 说明降级；xAI 走提示词软约束。

- **实时正文**：正文默认按实时抓取，不对外暴露缓存时长参数。Tavily 固定传 `max_age_hours: 0`；Exa 在请求正文与 `/contents` 时固定传 `contents.maxAgeHours: 0`；Firecrawl 搜索与单页抓取固定传 `maxAge: 0`；xAI 通过提示词要求优先最新来源并传递 `freshness` 时间窗口；智谱 Reader 固定传 `no_cache: true`。

### `web-fetch`

| 参数 | 说明 |
| --- | --- |
| `url` | 必填，要抓取的 HTTP(S) 地址 |
| `format` | `markdown`（默认）、`text`、`html`、`json`、`links`。Tavily、百度 AI Search 与智谱返回原生 `text`；其他仅返回 Markdown 的实例在请求 `text` 时由公共服务转换；`html` / `json` / `links` 仅 Firecrawl 与 Cloudflare 兑现，链上其余实例跳过 |
| `schema` | JSON 抓取结构；单独出现时当作 `json`。仅 Firecrawl、Cloudflare |
| `provider` | 可选：`tavily`、`exa`、`firecrawl`、`deepseek`、`kimi`、`cloudflare`、`anysearch`、`zhipu`、`baidu` |

- **百度 AI Search 抓取**：仅支持 `markdown` 与原生 `text`，不支持 `html`、`json`、`links`。
- **智谱抓取**：Reader 支持 `markdown` 与原生 `text`。

### `web-map`

| 参数 | 说明 |
| --- | --- |
| `url` | 必填，要遍历的 HTTP(S) 地址 |
| `instructions` | 站点地图指引，仅 Tavily 兑现；Firecrawl 跳过并写 notes |
| `limit` | 返回条数，范围 1–100，默认 50 |
| `provider` | 可选：`tavily`、`firecrawl` |

## 返回格式与失败排查

三个工具都返回 `content`（模型可读文本）、`details`（TUI 摘要）和 `structuredContent`（结构化数据）：

- **成功时**：`providerUsed` 标明供应商，搜索条目也保留来源。候选实例失败后切换成功时，`degraded` 为 `true`，包括本地密钥配额拦截后切换；能力预筛和搜索质量调整不算切换。`notes` 说明搜索深度、结果条数等调整。
- **失败时**：`error` 给出可公开的原因；`attempts` 按顺序列出已请求且失败的供应商（`provider`、`code`、可选 `status`），同一供应商可以出现多次。`unattempted` 列出候选链中没有发出请求的项（`provider`）。预筛、请求前拦截和取消本身不计入失败尝试。取消时模型文本只显示“请求已取消”，结构化结果保留此前的失败请求。
- **本地排查**：实例 ID、预筛原因和上游错误详情保留在 `details` 和 TUI 中；展开成功结果可查看此前的失败记录。`/search` 面板和 `/search status` 显示上次命中的实例和各实例的上次错误。

## 命令

```text
/search                     打开交互式设置面板
/search status              查看实例状态以及搜索、抓取顺序
/search test [实例]         发起一次连通性测试请求
/search login cloudflare [实例]    打开 Cloudflare OAuth 授权登录页面
/search logout cloudflare [实例]   撤销并清除对应实例的 Cloudflare OAuth 令牌
/search migrate cloudflare <实例>  将旧版授权迁移到指定实例
```

## 相关文件

| 路径 / 变量 | 用途 |
| --- | --- |
| `~/.pi/agent/search.json` | 默认配置文件 |
| `PI_SEARCH_CONFIG` | 覆盖配置文件路径的环境变量 |
| `~/.pi/agent/search-oauth/<实例名>+<accountId>.json` | 实例 OAuth 令牌（目录 `0700`、文件 `0600`） |
| `~/.pi/agent/search-oauth.lock.sqlite` | 配置与 OAuth 写入的短互斥锁，不保存令牌 |

## 开发检查

```bash
npm ci
npm run check
npm test
npm run pack:check
```

## 许可证

MIT
