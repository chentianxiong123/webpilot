# webpilot

真实网页大模型直控电脑：OpenAI 兼容入口 + MCP 网关 + 账号池。

- **入口**：Chrome/CDP 真实网页聊天页（真实登录态与指纹，不新开 tab）
- **大脑**：网页版大模型，输出单动作 JSON
- **执行**：本地确定性执行器直控电脑
- **对外**：OpenAI 兼容 API + MCP Streamable HTTP
- **调度**：平台 FIFO 整轮锁、多账号池
- **协议**：单动作严格校验，失败显式报错，不静默兜底

仅自有账号、个人合规自用；仓库不含站点适配绕过风控实现。

## 当前进度

已完成 TS 核心骨架（旧 C++ OBS 插件代码只保留在分支 `legacy/obs-plugin` 作参考）：

- `src/protocol.ts`：单动作 `{tool, args}` 严格解析；未知字段、非法工具名、args 非对象、坏 JSON 全部拒绝
- `src/scanner.ts`：扫描回复里的围栏块；只接受显式 `webpilot` 块或形态明确的 `{tool,args}` JSON；忽略普通代码块与结果块
- `src/executor.ts`：与 pi 默认集对齐的 4 个工具：`read`、`bash`、`edit`、`write`；工作目录限制、超时、输出截断
- `src/cli.ts`：`validate` 只校验不执行；`run` 执行扫描到的动作
- `tests/core.test.ts`：10 个全离线测试

未实现：浏览器控制、OpenAI 兼容层、MCP 网关、账号池、真实网页闭环。

## 运行

```bash
npm install
npm run typecheck
npm test
node src/cli.ts validate <file>
node src/cli.ts run <file> --workdir .
```

## 协议

```json
{"tool":"bash","args":{"command":"ls -la"}}
```

动作块放在 ```` ```webpilot ```` 围栏里；普通代码块不会触发。
