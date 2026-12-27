# Changelog

## 1.4.1

- 指定供应商遇到不支持的参数或格式时，明确提示去除供应商指定并给出对应调整建议（区分参数本身不支持、取值/数量/组合受限与操作能力限制）。
- 默认链失败时补充供应商级参数预筛跳过原因与各供应商调整条件；默认链成功时不附带预筛跳过说明。
- 空白 `provider` 与 `country` 参数按省略处理，非空非法值仍按参数错误拒绝。

## 1.4.0

- 新增 Kimi Web Search Pro 搜索与 Fetch Markdown 抓取供应商。
- 新增百度 AI Search 供应商：支持 Bearer API Key、域名与时效筛选，以及 Markdown/纯文本网页抓取。
- 新增智谱 Web Search/Reader 供应商，支持 Bearer API Key、单域名过滤、时间范围映射和 Markdown Reader。
- 公共 PR #8：配置与 OAuth 写入使用稳定的短 SQLite 锁并拒绝过期 ConfigStore 快照；AnySearch 支持匿名/Bearer，带凭证的远程 HTTP 被拒绝。

## 1.3.0

- `/search` TUI 主面板重构为「供应商」「搜索优先级」「抓取优先级」「全局配置」分类入口，新增搜索/抓取优先级可视化排序组件与凭据快捷键管理列表（支持按 `d`/`Delete`/`Backspace` 删除凭据、抓取调序、`Esc` 保存）；实例列表与编辑页标题仅显示凭据数量，打码摘要集中在凭据列表页展示。
- 故障切换默认覆盖 `auth`/`quota`/`rateLimit`/`server`/`network`/`timeout`/`invalidRequest`（仅本地参数校验与 `aborted` 默认中止），HTTP `408` 归类为 `timeout`；修复各适配器 HTTP 200 业务失败与 AnySearch 空正文提取的错误分类，使业务失败正常参与切换重试，并避免无抓取能力实例因设置 `priority` 混入 `fetchChain`。
- 支持按 `Retry-After` 重试头与冷却类错误冷却对应 Key 或实例，全部 Key 冷却后暂时跳过该供应商且不计入 `maxAttempts`（整条链全部冷却时按最早到期兜底）；本地配额跳过同样不计入 `maxAttempts`，`maxAttempts` 默认尝试完当前可用链。
- 新增全局 `failover.cooldownSeconds`（`0` 关闭全局冷却）以及实例级 `cooldownSeconds`、`retrySameInstance`、`timeoutMs`、`failover` 独立覆盖配置，均可在 `/search` 面板中调整。

## 1.2.1

- Cloudflare OAuth 按实例管理凭据和账号绑定；旧授权只迁移到一个实例，存储故障不再阻断其他供应商。

## 0.1.2

- `web-search`、`web-fetch`、`web-map` 不再接受 `instance` 或 `chain`。默认沿用配置顺序；点名供应商时传 `provider`，只在当前链上同供应商的实例间切换。`/search test <实例ID>` 保留。
- 三个工具的公共结果只报告供应商、任务说明与实际请求的错误分类。实例 ID、跳过原因和上游原始错误保留在本地诊断中；成功切换后也保留前一跳的失败记录。
- 搜索会在请求前跳过不能兑现域名过滤或 Markdown 正文的实例。xAI 不再截断超过 5 个域名的列表；带域名过滤的请求会跳过固定启用 `x_search` 的实例。
- `web-fetch` 保留 Tavily 原生纯文本，只转换 Markdown。`json` 和 `links` 序列化后超过 12,000 字符会报本地输出错误，不返回残缺内容或切换供应商。
- `failover.maxAttempts` 默认 3，不再用当前链长校验；超时默认在 `stopOn` 中。Cloudflare 按实际端点检查账号，缺账号的操作不发请求。`limits.maxPages` 保留为配置字段，三个工具都不使用。
- 多个进程共用同一 `search-usage.json` 时，发送前在 SQLite 旁文件锁内持久预占。校准和清零只修改已确认次数；崩溃遗留的预占保留至周期结束，旧计数保留；本地结算失败不重发请求。
- Cloudflare OAuth 登录只回填使用该身份且未绑定账号的启用实例；保留账号变量引用，静态凭据失效时不改用 OAuth。

## 0.1.1

- 版本号递增，包内容与 0.1.0 相同

## 0.1.0

- 首个版本：`web-search`、`web-fetch` 两个工具与 `/search` 命令
- 内置八家搜索与抓取供应商：tavily、exa、firecrawl、deepseek、xai、cloudflare、anysearch、tencent，支持直连（sdk）、上游密钥池网关（pool）和自定义代理（proxy）三种接入模式
- 配置层：JSONC 保留注释、`${VAR}` 插值、默认内置匿名 `anysearch` 兜底（移除后不再兜底）、默认链按优先级排序、显式链完全覆盖
- 传输层：凭证池与冷却、按密钥调用次数硬限额与周期轮转（持久化在 `search-usage.json`）、并发闸门、超时与取消、错误分类后换链上下一个实例
- 统一搜索参数与实时策略：`quality`、`sourceMode`、`topic`、`country` 跨供应商映射与降级说明，正文默认按实时抓取，xAI 支持模型配置、实例级 `xSearch` 开关与提示词软约束
- 结果来源与失败尝试链：成功响应、TUI 摘要与每条搜索结果带出 `providerUsed`，失败响应返回按顺序排列的尝试链与未尝试实例
- 腾讯云元宝搜索：采用服务 API KEY 兼容模式（`api.wsa.cloud.tencent.com/SearchPro`，`Authorization: Bearer` 鉴权），默认单密钥每自然月 2000 次硬限额保护后付费免费额度；SearchPro 只做搜索，按 10 条或 20 条档位返回
- Cloudflare OAuth：支持 `/search` TUI 授权登录页面与 `/search login|logout cloudflare` 命令，内置 PKCE、令牌自动刷新、Account ID 回填与撤销，令牌文件权限 `0600`
- 设置面板：实例列表与状态、新建（留空自动生成随机实例名）、编辑、删除、测试连接，支持 `sdk`/`proxy` 多密钥添加与逐条移除、按密钥调用限额配置与用量校准、xAI 模型配置、各供应商 `baseUrl` 路径层级与专属密钥提示，凭证全程打码
- web-fetch 支持 html / json / links，schema 由 Firecrawl 与 Cloudflare 兑现
- web-fetch `format=text` 由 Tavily 走官方 `/extract` 纯文本，其余实例抓 markdown 再本地转换
- 独立 `web-map` 工具，Tavily `/map` 与 Firecrawl `/v2/map`
