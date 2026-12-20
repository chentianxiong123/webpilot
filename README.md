# webpilot

真实网页大模型直控电脑：OpenAI 兼容入口 + MCP 网关 + 账号池 + DAG 执行。

- **入口**：Chrome/CDP 真实网页聊天页（真实登录态与指纹，不新开 tab）
- **大脑**：网页版大模型，输出严格 JSON 动作 / 计划
- **执行**：本地确定性执行器直控电脑（shell / 文件 / 浏览器 / HTTP）
- **对外**：OpenAI 兼容 API + MCP Streamable HTTP
- **调度**：平台 FIFO 整轮锁、多账号池、DAG 依赖与并行
- **协议**：严格 JSON Schema 校验，失败显式报错，不静默兜底

仅自有账号、个人合规自用；仓库不含站点适配绕过风控实现。

## 当前进度

已完成 TS 核心骨架（从零重写，旧 C++ OBS 插件代码只保留在分支 `legacy/obs-plugin` 作参考）：

- `src/protocol.ts`：`action` / `plan` 严格 JSON 解析；未知字段、重复 id、未知依赖、自依赖、环全部拒绝
- `src/scanner.ts`：扫描回复里的围栏块；只接受显式 `webpilot` 块或形态明确的 action/plan JSON；忽略普通代码块与结果块
- `src/executor.ts`：`computer.exec`、`file.read`、`file.write`、`file.list`、`http.request`；工作目录限制、超时、输出截断、网络默认关闭
- `src/dag.ts`：DAG 拓扑执行、依赖等待、并发上限、join、`{{nodes.<id>.result}}` 引用、失败传播
- `src/cli.ts`：`validate` 只校验不执行；`run` 执行扫描到的任务
- `tests/core.test.ts`：12 个全离线测试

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

单动作：

```json
{"kind":"action","id":"a1","tool":"computer.exec","args":{"cmd":"ls -la"}}
```

DAG：

```json
{"kind":"plan","id":"p1","nodes":[
  {"id":"n1","tool":"file.list","args":{"path":"."}},
  {"id":"n2","tool":"computer.exec","args":{"cmd":"npm test"},"deps":["n1"]}
]}
```

任务块放在 ```` ```webpilot ```` 围栏里；普通代码块不会触发。
