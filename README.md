# webpilot

真实网页大模型的 OpenAI 兼容网关。外部客户端（pi）调 `/v1/chat/completions` →
webpilot 通过 CDP 把文本发进你已登录的网页聊天 → 网页模型输出 markdown 代码块工具调用 →
webpilot 解析成 `assistant.tool_calls` 返回 → **外部客户端自己执行工具** →
下一次请求带 `role=tool` 结果 → webpilot 回灌网页 → 循环到最终文本。

- **入口**：Chrome/CDP 真实网页聊天页（真实登录态与指纹，只复用已打开的 tab）
- **大脑**：网页版大模型
- **执行**：外部客户端（如 pi）；webpilot 不执行本地工具
- **形态**：**纯 CLI + HTTP 网关，不做 web 前端**
- **不做**：MCP、账号池、页面内 fetch/内部接口、登录站点后台、格式错误自动兜底

关键原则：

- **UI 驱动**：只走页面交互（点、打字、读 DOM），不抓站点内部请求、不读它的日志
- **不关闭 tab**：找不到就自动开一个（`autoOpenTabs`，每平台每进程一次）；开了又被关掉就明确报错
- **不造协议**：对话全中文自然语言，唯一标记是 markdown 代码块（语言标记=工具名，正文=参数 JSON）
- **失败显式报错**：不静默降级、不自动重发

## 组件

| 文件 | 作用 |
|---|---|
| `src/browser.ts` | CDP 连接现有 Chrome，只复用已打开 tab |
| `src/chatpage.ts` | 发送/等待/取值/续接/上传/清空聊天历史/选项切换/联网搜索展开 |
| `src/targets.ts` | 平台目标发现、整轮串行、会话池接线、压缩指纹排名、换会话 |
| `src/sessions.ts` | 会话池（`state_dir/sessions.json`）：设定标记、上下文账、压缩指纹、换会话标记 |
| `src/server.ts` | OpenAI 兼容 HTTP：`/health`、`/v1/models`、`/v1/chat/completions`、`/v1/sessions`、`/v1/sessions/rebase` |
| `src/tool_format.ts` | markdown 代码块 → `tool_calls`（弯引号还原、schema 补类型） |
| `src/tool_prompt.ts` | 渐进式暴露的三句话：身份提示 / 工具说明 / 压缩交接开场 |
| `src/compaction_guard.ts` | 压缩请求识别（history/update/prefix）、指纹绑定、交接摘要提取 |
| `src/protocol_guard.ts` | 识别外来的工具调用写法（用于浏览器内纠正一次） |
| `src/usage.ts` | 字符估算 + 账本（`state_dir/usage.json`，带 `schema_version`） |
| `src/rate_limits.ts` | 每日轮次护栏（默认 1000）+ 提问前随机间隔。没有冷却 |
| `src/locks.ts` / `src/file_lock.ts` | 平台整轮锁 / 跨进程文件锁 + 原子写 |
| `src/profiles.ts` | Chrome profile 管理；缓存物理隔离（`--disk-cache-dir`） |
| `src/cli.ts` | `parse` / `serve` / `profiles` / `sessions` / `usage` |
| `platforms/*.json` | 10 家站点配置（豆包/DeepSeek/Kimi/通义/智谱/元宝/秘塔/商汤/文心/通义国际） |

## 协议（唯一标记：markdown 代码块）

网页模型输出：

````text
先看一下目录。

```bash
ls -la
```
````

解析为 `assistant.tool_calls`：`bash` + `{"command":"ls -la"}`。

外部客户端执行后回传：

```json
{"role":"tool","tool_call_id":"call_...","content":"总用量 12\n..."}
```

webpilot 用 `bash 的结果：` + markdown 代码块把原始输出回灌网页（不裸贴，裸贴会被站点
markdown 吃掉缩进、把 `**` 当强调、把直引号排成弯引号）。详见 [`docs/对话格式.md`](docs/对话格式.md)。

## 会话身份

客户端带 `x-session-id`（pi 的 openrouter 亲和格式）→ 会话键就是 `平台#会话id`，
**一个真会话一条账，不靠时间猜**。没带才退回按平台粘。

pi 压缩时发的 1～2 个请求**不带这个头**，只能靠内容指纹（每轮消息开头 40 字）找回是哪个会话；
绑不上就报 `COMPACTION_UNBOUND`，不猜。压缩完下一轮带 `<summary>` 回来时清页面换会话，
摘要 + 最近对话（用户/助手的话 + 工具调用命令本身，不带工具结果）拼进开场。详见 [`docs/压缩与轮换.md`](docs/压缩与轮换.md)。

## 账

只有自己这一侧：我们发出去的字、我们收回来的字，按系数累加（汉字 1.22 字 1 token、其余 1.6 字 1 token）。
**不登录站点后台、不读它的日志、不抓它的内部请求。**

`usage.json` 四字段：`tokens_in = tokens_cached + tokens_fresh`、`tokens_out`，带 `schema_version`；
逐轮记，**抛错的那一轮也记**（回答按 0 算）。会话池另记不变量
`context_tokens == seed_tokens + sent_tokens + answer_tokens`。详见 [`docs/usage.md`](docs/usage.md)。

## 运行

```bash
npm install
npm run typecheck
npm test                 # 518 个离线测试（mock 网页 + 真 Chrome headless），不烧额度

node src/cli.ts serve --platform platform.newapi.json --cdp http://127.0.0.1:9222 \
  --port 8787 [--host 0.0.0.0] [--token KEY] [--state-dir state] \
  [--max-rounds-per-day 1000] [--platform-cooldown-s 300] [--no-usage]

node src/cli.ts profiles list --root ./profiles
node src/cli.ts profiles launch --root ./profiles --port 9222 alice [--headless] [--visible]
node src/cli.ts sessions --state-dir state [--platform newapi/agnes]   # 看会话账
node src/cli.ts sessions clear --state-dir state --platform newapi/agnes
node src/cli.ts usage --state-dir state                                 # 看总账
node src/cli.ts parse <file>                                            # 只解析工具块
```

`sessions` / `usage` 是纯读文件的对账命令：不连浏览器、不发请求。

## 真机测试约定

真机**不自己起浏览器、不自己登录**，只接管你已经登录好的那个 Chrome，一个浏览器干到底：

```bash
google-chrome --remote-debugging-port=9222 \
  --user-data-dir=$HOME/.config/webpilot-chrome \
  http://192.168.31.213:3000/playground
```

```bash
npm run preflight:newapi   # 只读体检：CDP/登录态/模型/按钮/限速/账本，不发消息
npm run test:browser       # New API 游乐场多场景（烧额度）
npm run smoke:newapi       # 单条工具闭环
```

脚本只做页面交互：找不到 `/playground` 直接报错（不新开 tab），看到 `/sign-in` 直接报错（不代登录），
场景之间用页面自带「清空聊天历史」+ 确认弹窗的「清空」，**绝不 reload**
（reload 触发 refresh token 轮换 → 会话被撤 → 跳登录）。

## 文档

- [`docs/status-roadmap.md`](docs/status-roadmap.md)：设计、现状、不足、下一步
- [`docs/对话格式.md`](docs/对话格式.md)：网页侧协议（中文自然语言 + markdown 代码块）
- [`docs/压缩与轮换.md`](docs/压缩与轮换.md)：pi 压缩请求怎么认、怎么换会话
- [`docs/usage.md`](docs/usage.md)：token 记账口径与红线
- [`docs/平台配置.md`](docs/平台配置.md)：10 家平台配置字段
- [`docs/浏览器运行.md`](docs/浏览器运行.md)：不抢焦点（窗口挪出屏幕）、鼠标轨迹、全局输入锁
- [`docs/profile.md`](docs/profile.md)：Chrome profile 与缓存隔离
- [`docs/错误码与重试机制.md`](docs/错误码与重试机制.md)：pi 的重试决策（status + message 模式）与 webpilot 错误设计
- [`docs/打字缓冲区映射-讨论.md`](docs/打字缓冲区映射-讨论.md)：逐字符打字流映射到浏览器的设计讨论（不实施）
- [`docs/pi-消息注入全解析.md`](docs/pi-消息注入全解析.md)：pi 会注入哪些消息、什么时候注入、webpilot 怎么处理

仅自有账号、个人合规自用；仓库不含站点适配绕过风控实现。
