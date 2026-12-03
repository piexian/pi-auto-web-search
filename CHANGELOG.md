# Changelog

## 0.1.0

- 首个版本：`web-search`、`web-fetch` 两个工具与 `/search` 命令
- 内置八家搜索与抓取供应商：tavily、exa、firecrawl、deepseek、xai、cloudflare、anysearch、tencent，支持直连（sdk）、上游密钥池网关（pool）和自定义代理（proxy）三种接入模式
- 配置层：JSONC 保留注释、`${VAR}` 插值、默认链按优先级排序、显式链完全覆盖
- 传输层：凭证池与冷却、并发闸门、超时与取消、错误分类后换链上下一个实例
- 统一搜索参数与实时策略：`quality`、`sourceMode`、`topic`、`country` 跨供应商映射与降级说明，正文默认按实时抓取，xAI 支持实例级 `xSearch` 开关与提示词软约束
- 结果来源与失败尝试链：成功响应、TUI 摘要与每条搜索结果带出 `providerUsed`，失败响应返回按顺序排列的尝试链与未尝试实例
- 腾讯云元宝搜索：内置 TC3-HMAC-SHA256 签名，凭证写 `SecretId:SecretKey`，临时凭证加可选 token；SearchPro 只做搜索，按 10 条或 20 条档位返回
- Cloudflare OAuth：支持 `/search` TUI 授权登录页面与 `/search login|logout cloudflare` 命令，内置 PKCE、令牌自动刷新、Account ID 回填与撤销，令牌文件权限 `0600`
- 设置面板：实例列表与状态、新建、编辑、删除、测试连接，提供各供应商专属密钥格式提示（含腾讯云 `SecretId:SecretKey` 与临时 `token`），凭证全程打码
