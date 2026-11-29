# Changelog

## 0.1.0

- 首个版本：`web-search`、`web-fetch` 两个工具与 `/search` 命令
- 七个预制板 tavily、exa、firecrawl、deepseek、xai、cloudflare、anysearch，三档模式 sdk / pool / proxy
- 配置层：JSONC 保留注释、`${VAR}` 插值、默认链按优先级排序、显式链完全覆盖
- 传输层：凭证池与冷却、并发闸门、超时与取消、错误分类后换链上下一个实例
- Cloudflare OAuth：授权码加 PKCE、令牌刷新与 revoke，令牌文件权限 0600
- 设置面板：实例列表与状态、新建、编辑、删除、测试连接，凭证全程打码
