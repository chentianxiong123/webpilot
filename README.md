# webpilot

真实网页大模型 OpenAI 兼容网关：网页输出工具块 → `tool_calls` 交给外部客户端（如 pi）执行 → `role=tool` 结果回灌网页。

- **入口**：Chrome/CDP 真实网页聊天页（真实登录态与指纹，不新开 tab）
- **大脑**：网页版大模型，输出工具块 / OpenAI tool_calls
- **执行**：外部客户端（如 pi）执行工具；webpilot 不执行本地工具
- **对外**：OpenAI Chat Completions 兼容（`/v1/models`、`/v1/chat/completions`、SSE）
- **调度**：平台 FIFO 整轮锁、错误冷却、每日轮次上限、Chrome profile 管理
- **协议**：对话全中文自然语言，唯一标记是 markdown 代码块（语言标记=工具名，正文=参数 JSON）；转 OpenAI `tool_calls`。详见 [`docs/对话格式.md`](docs/对话格式.md)
- **平台配置**：`platforms/*.json` 是从老项目 `AIweb2mcp/platforms_data.json` 搬来的 10 家站点（豆包/DeepSeek/Kimi/通义/智谱/元宝/秘塔/商汤/文心/通义国际），选择器是真机踩出来的，字段映射见 [`docs/平台配置.md`](docs/平台配置.md)
- **Profile**：缓存物理隔离（`--disk-cache-dir` 指向 tmpfs），不删缓存、不删 profile。详见 [`docs/profile.md`](docs/profile.md)
- **压缩与轮换**：pi 的压缩请求不是要拦的东西——它是换网页会话的触发器，摘要就是交接材料。详见 [`docs/压缩与轮换.md`](docs/压缩与轮换.md)

仅自有账号、个人合规自用；仓库不含站点适配绕过风控实现。

详细现状、不足与后续路线见 [`docs/status-roadmap.md`](docs/status-roadmap.md)。

## 当前进度

已完成 TS 核心（旧 C++ OBS 插件代码只保留在分支 `legacy/obs-plugin` 作参考）：

- `src/tool_format.ts`：只认 markdown 代码块工具调用（围栏语言标记命中已声明工具名、正文是 JSON 对象）；弯引号还原；按工具 schema 补正类型；构造 OpenAI `tool_calls`。旧协议 `工具 名称` + `key=value` 已废弃
- `src/openai.ts`：OpenAI Chat Completions 消息、`tool_calls`、`role=tool` 回传、响应构造
- `src/browser.ts`：CDP 连接现有 Chrome，只复用已打开 tab，不新开/不关闭
- `src/chatpage.ts`：selector 候选、输入框兜底、浮层关闭、CDP 拟人点击/打字、登录态检查、拖拽上传、回答稳定判定、验证码/掉登录/选择器缺失显式报错、URL 与侧边栏标题两种浏览器续接
- `src/session_state.ts`：按平台独立持久化浏览器续接状态
- `src/targets.ts`：按当前打开的 tab 发现目标，不新开；同平台整轮串行，缺 tab 只记录；状态展示 cid/calls 且重启可恢复
- `src/locks.ts` / `src/rate_limits.ts`：平台队列、错误冷却、每日轮次上限，持久化
- `src/profiles.ts`：Chrome profile 列出/创建/检查/启动参数/`launch`（独立 user-data-dir + CDP 端口；拒绝删除用户数据）
- `src/server.ts`：OpenAI 兼容网关（注：`stream:true` 是协议兼容壳，网页回答结束后再分片输出，不是真实时 token 流）（`/v1/models`、`/v1/chat/completions`、SSE 协议兼容输出、token）；网页工具块转 `assistant.tool_calls`，末尾 `role=tool` 结果用自然语言 + 代码块合并回灌网页
- `src/cli.ts`：`parse` / `serve` / `profiles`
- 配置：单平台 JSON、多平台数组或 `{cdp_url,state_dir,platforms}`；平台 key 重复明确报错
- `tests/browser_mock.test.ts`：真实 Chrome headless + 本地 mock 聊天站，验证 CDP、发送/判稳、URL/标题续接、验证码、多工具块原样返回、TargetSupervisor
- `tests/infra_mock.test.ts` / `tests/server_mock.test.ts` / `tests/config_profiles_more.test.ts`：锁、限速、profile、多平台配置、OpenAI HTTP/SSE 全 mock
- `tests/e2e_mock.test.ts`：全链路 e2e（mock 网页 + 真实 Chrome headless + 真实 OpenAI HTTP/SSE 兼容输出 + 模拟 pi 外部执行工具 + tool 回灌）

已真机验证：chatjimmy.ai 纯对话 OpenAI JSON/SSE 打通（见 `platform.jimmy.json` + `npm run smoke:jimmy`）。

未实现：工具型平台真机联调；自动 resume；多 tab 路由；账号池与 MCP 明确不做。

## 运行

```bash
npm install
npm run typecheck
npm test
node src/cli.ts parse <file>
node src/cli.ts serve --platform platform.example.json --cdp http://127.0.0.1:9222 --port 8787 --token KEY
node src/cli.ts serve --config config.example.json --port 8787 --token KEY
node src/cli.ts profiles list --root ./profiles
node src/cli.ts profiles launch --root ./profiles --port 9222 alice --headless
npm run test:e2e
npm run smoke:jimmy   # 真实 chatjimmy.ai 纯对话冒烟（不测工具，需外网）
npm run smoke:jimmy:multi  # 真实 chatjimmy.ai 双 tab/双平台/多轮/SSE 冒烟
npm run smoke:newapi      # New API 游乐场真机工具闭环（需你自己开着 CDP 的 Chrome）
npm run serve -- --platform platform.newapi.json --cdp http://127.0.0.1:9222 \
  --port 8787 [--host 0.0.0.0] [--no-usage]   # 起 OpenAI 兼容网关
npm run test:browser      # New API 游乐场真机多场景（同上，等价老项目 pytest -m browser）
                          # 同一份场景也进了 npm test（mock 网页 e2e），不烧额度
npm run preflight:newapi  # 真机前的只读体检：CDP/登录态/模型/按钮/限速与账本（不发消息、不烧额度）
```

### 真机测试约定（对齐 AIweb2mcp）

真机测试**不自己起浏览器、不自己登录**，只接管你已经登录好的那一个 Chrome，一个浏览器干到底：

```bash
google-chrome --remote-debugging-port=9222 \
  --user-data-dir=$HOME/.config/webpilot-chrome \
  http://192.168.31.213:3000/playground
```

在该窗口手工登录并选好模型，然后：

```bash
npm run test:browser              # 默认连 http://127.0.0.1:9222
NEWAPI_CDP=http://127.0.0.1:9334 npm run test:browser
```

脚本只做页面交互：找不到 `/playground` 直接报错（不新开 tab），看到 `/sign-in` 直接报错（不代登录），场景之间用页面自带「清空聊天历史」（不 reload）。`npm test` 保持全离线 mock。

开跑前先体检（只读，不发任何消息）：

```bash
npm run preflight:newapi
NEWAPI_MODEL=agnes/agnes-3.0-flash NEWAPI_STATE_DIR=/tmp/webpilot-newapi-service/state npm run preflight:newapi
```

它输出 CDP 地址、页面 URL、当前模型、输入框/发送/清空按钮状态、页面上已有几条回答、
`limits.json`（每日轮次与冷却）和 `usage.json`（累计 token 账本）；有问题就 `ok:false` 并列出 `problems`。

### 会话续接

`serve` 启动时会读 `state_dir/sessions/<平台>.json`。如果那个 tab 停在平台首页、状态里有 cid，
webpilot 会自动回到上次那个会话（`autoResume`，默认开；`new TargetSupervisor({ autoResume: false })` 可关）。
续接失败（会话被清空/服务端删了）时清掉失效 cid，并在 `status().warn` 里写明，**不会静默拿旧 cid 硬发**。

### usage 与 tool_choice

- `usage` 是按字符估算的（汉字 1 字 1 token、其余 2 字 1 token），口径见 `docs/usage.md`；`serve` 还会累计到 `state_dir/usage.json`。
- `tool_choice`：`none` 不发工具；`auto`/省略走全量工具；指定函数时只暴露那一个工具；`required` 但模型没输出工具调用 → **明确 400**（不重发、不兜底）。
- `stream:true` 是合成 SSE（网页答完再分块吐出），响应头 `x-webpilot-stream: synthetic` 标明。

## 协议

模型输出：

```text
工具 Bash
command=ls -la
```

解析为：

```json
{"id":"call_...","type":"function","function":{"name":"Bash","arguments":"{\"command\":\"ls -la\"}"}}
```

外部客户端执行后，把结果以 OpenAI tool 消息回传：

```json
{"role":"tool","tool_call_id":"call_...","content":"..."}
```
