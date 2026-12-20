# webpilot

真实网页大模型直控电脑：OpenAI 兼容入口 + MCP 网关 + 账号池 + DAG 执行。

- **入口**：Chrome/CDP 真实网页聊天页（真实登录态与指纹，不新开 tab）
- **大脑**：网页版大模型，输出严格 JSON 动作 / 计划
- **执行**：本地确定性执行器直控电脑（shell / 文件 / 浏览器 / HTTP）
- **对外**：OpenAI 兼容 API（`/v1/chat/completions`、`/v1/models`）+ MCP Streamable HTTP
- **调度**：平台 FIFO 整轮锁、多账号池（冷却/每日上限/熔断）、DAG 依赖与并行
- **协议**：严格 JSON Schema 校验，失败显式报错，不静默兜底

仅自有账号、个人合规自用；仓库不含站点适配绕过风控实现。

## 状态

初始化仓库：旧 OBS 插件代码已归档到分支 `legacy/obs-plugin`，`master` 仅保留本简介，后续从零搭建。
