# webpilot 现状、不足与下一步

> 记录当前已实现范围、关键决策、未完成项和后续路线。代码基线以 `master` 为准。

## 0. 压缩请求（已实现）

pi 压缩时发 1～2 个请求（历史摘要 / turn-prefix），**都不带 `x-session-id`**
（pi 那边 `cacheRetention: "none"`，亲和头不挂）。靠内容指纹绑定到会话：

- 压缩 payload 是**一整段序列化历史**（`# Conversation\n[User]: …`），所以按整条 hash 对不上，
  只能按子串找：每轮把消息开头 40 字记进会话账（system 跳过，太短不取）
- 压缩请求进来时数命中：唯一最高且 ≥ 2 条才绑；并列或零命中报 `COMPACTION_UNBOUND`
- 绑定后把摘要指令发进网页，回答原样回 pi；不发设定、不计轮数

不照抄 agentline 的「回空摘要」：它上游是 API agent，我们上游是网页。

换会话、清空、交接**不是现在的事**。详见 [`压缩与轮换.md`](压缩与轮换.md)。

## 1. 定位

真实网页大模型 OpenAI 兼容网关：

```text
外部客户端(pi)
  → POST /v1/chat/completions
  → webpilot 复用现有 Chrome tab，把输入发进网页聊天
  → 网页输出工具文本块
  → webpilot 解析为 assistant.tool_calls 返回
  → 外部客户端执行工具
  → 下一次请求带 assistant.tool_calls + role=tool 结果
  → webpilot 提取末尾 tool 结果并回灌网页
  → 循环，直到网页返回最终文本
```

关键原则：

- **工具由外部客户端执行，webpilot 不执行本地工具**
- **不新开/不关闭用户 tab**，只通过 CDP 连接现有 Chrome
- **账号池 / MCP 明确不做**
- **不造新协议**：对话全中文自然语言，唯一标记是 markdown 代码块（语言标记=工具名，正文=参数 JSON）；见 `docs/对话格式.md`
- **失败显式报错**，不做静默兜底
- **协议**：全中文提示词（第一句只给身份+想清楚+本轮无工具；第二句给 bash-only 工具说明，用户接话口吻）+ 唯一标记 markdown 代码块；见 `docs/对话格式.md`

## 2. 当前已实现

### OpenAI 入口

`src/server.ts`

- `GET /health`
- `GET /v1/models`
- `POST /v1/chat/completions`
- 可选 Bearer token 鉴权
- 非流式普通 JSON 响应
- `stream: true` 时返回 OpenAI SSE 协议兼容输出
- `tools`（请求里带的工具 schema）用于解析网页工具块时做参数类型转换
- 网页工具块转为 `assistant.tool_calls`，`finish_reason = "tool_calls"`
- 渐进式暴露：首轮带 `tools` 时先发「用户原话 + 身份/思考/本轮无工具」，收到复述后再自动发第二句（写死的 bash-only 工具说明），取第二句回答做解析
- 末尾 `role=tool` 消息：`工具名 的结果：` + markdown 代码块包原始输出（不加提示语；裸贴会被站点 markdown 吃掉缩进/星号/引号）
- 解析器：只认 markdown 代码块（语言标记=已声明工具名，正文一行 JSON）；弯引号还原；`json` 围栏里的 `tool`/`name`/`function` 包套形状也能还原

### 浏览器自动化

`src/browser.ts` / `src/chatpage.ts` / `src/targets.ts`

- `chromium.connectOverCDP` 连接现有 Chrome
- 只查找/复用已打开 tab，找不到明确报 `BrowserError`，绝不新开 tab
- selector 候选：所有选择器支持单字符串、分号分隔串、数组，逐个试第一个可见命中并去重
- 输入框：配置候选 + `[contenteditable="true"]` / `[role="textbox"]` / `textarea` 兜底；`pick_largest_input` 多匹配取面积最大
- 浮层处理：点击前检测输入框中心是否被 dropdown/modal/menu 等浮层遮挡，Escape + 点击空白最多 3 次，仍遮挡明确抛错
- 拟人输入：全局输入锁串行；CDP 缓动鼠标轨迹点击；空格则 fallback 同坐标 CDP 按下/抬起；逐字随机延迟 + 约 8% 长停顿 + 标点后多停；长文本/换行仍 `fill`
- 回答等待：轮询可见答案区文本，连续稳定后返回；支持 `done_text` 完成信号、`fallback_stable_rounds`、`answer_max_len` 截断、`anchor_normalize`
- 登录态：`waitLoginState()` / `checkLoggedIn()` / `ensureLoggedIn()`；支持 `logged_in_selector`、`logged_out_selector`、`login_free`；掉登录抛 `LoginExpiredError`
- 验证码检测：CSS selector + 页面文本，命中抛 `CaptchaError`
- 拖拽上传：`uploadFile()` / `uploadPayload()` / `uploadPayloads()`；DataTransfer 合成 drop，清理输入区旧附件卡，等待附件卡进入完成态（`upload_chip_selector` / `upload_close_selector` / `upload_busy_markers`）；失败抛 `UploadError`
- 续接：
  - `url` 模式：按 `conversation_url_fmt` 跳转并复核 `conversation_id_pattern`
  - `title` 模式：按侧边栏标题匹配点击并复核当前标题
  - 找不到/不一致抛 `SessionLostError`
- `TargetSupervisor`：
  - 按 `platform.page_url_contains` 发现现有 tab
  - 同平台任务整轮串行（`KeyedMutex`）
  - 缺 tab 记录到 `missingTargets()`，不自动新开
  - tab URL 从首页跳到 `/chat/<cid>` 时复用运行时，不丢 `busy`
  - `status()` 展示 `cid/calls/busy/error/url`，状态重启后按平台恢复

### 调度与限制

`src/locks.ts` / `src/rate_limits.ts` / `src/session_state.ts`

- 平台 FIFO 整轮锁
- 失败冷却 `platform_cooldown_s`
- 会话粘性：键 = `平台#x-session-id`，没带按平台粘；换 id 时新账从旧账接手（`adopt`）
- 设定只在 `turns` 0→1、1→2 两轮发，之后永不重发
- 半截回答保险：markdown 围栏不成对 → `ANSWER_TRUNCATED`（不当答案返回）
- 每日轮次上限 `max_rounds_per_day`
- 限速状态落盘 `state/limits.json`，内部互斥避免并发覆盖
- 浏览器续接状态按平台落盘 `state/sessions/<platform>.json`
- 续接状态 `cid` 为空时拒绝保存

### Chrome profile 管理

`src/profiles.ts`

- profile 列出、创建、检查、尺寸统计
- 生成/启动独立 `--user-data-dir` + `--remote-debugging-port` 参数
- 明确拒绝删除 profile，绝不自动清理用户数据

### CLI

`src/cli.ts`

- `parse <file>`：只解析工具块并输出 OpenAI tool_calls
- `serve --platform/--config ...`：启动 OpenAI 网关
- `profiles list/create/inspect --root <dir>`

### 配置与示例

- 单平台 JSON：`platform.example.json`
- 多平台配置：数组或 `{ cdp_url, state_dir, platforms }`，示例 `config.example.json`
- 平台 key 重复、缺少必要字段、非法 JSON 都明确报错

### 测试

全部离线 mock，不碰真实平台：

- `tests/core.test.ts`：工具块解析、schema 类型转换、OpenAI 消息构造
- `tests/tool_format_more.test.ts`：工具块边界/参数组合
- `tests/openai_more.test.ts`：OpenAI 响应/SSE chunk 构造
- `tests/server_mock.test.ts`：OpenAI HTTP、tool_calls 返回、tool 结果合并、鉴权、错误码
- `tests/browser_mock.test.ts`：真实 Chrome headless + 本地 mock 聊天站，验证 CDP、tab 复用、发送判稳、URL/标题续接、验证码、多工具块原文、selector 候选、登录态、拖拽上传、done_text/answer_max_len、Supervisor 串行/恢复/reconcile/tab 关闭重开
- `tests/infra_mock.test.ts`：锁、限速、profile
- `tests/config_profiles_more.test.ts`：多平台配置、profile 启动参数
- `tests/e2e_mock.test.ts`：真实 Chrome headless + mock 网页 + 真实 HTTP/SSE 网关 + 模拟 pi 外部执行工具/回灌

最近一次全量结果：**450 passed，0 failed，typecheck 0 错**。

## 3. 关键决策记录

1. **工具执行在外部客户端**
   - 早期实现的 webpilot 内部工具执行器/内部工具循环已删除。
   - webpilot 只把网页工具块转成 `assistant.tool_calls`，工具由 pi 等外部客户端执行。

2. **多工具**
   - 网页一次输出多个 `工具 X` 文本块。
   - 解析成多个 `tool_calls` 一次返回。
   - 外部客户端逐条回传 `role=tool` 结果，webpilot 合并后一次回灌网页。

3. **工具块已改 markdown 代码块协议**（见 `docs/对话格式.md`）
   - 全中文自然语言，唯一标记是 markdown 代码块
   - JSON 只出现在工具调用代码块里，其他地方零 JSON
   - 支持引号、`\n` 等反转义
   - 按请求里的 `tools` schema 转换 `integer` / `number` / `boolean` / `array` / `object`
   - schema 匹配大小写不敏感
   - 不做 JSON 围栏/自造协议词

4. **流式输出不是真流式**
   - 当前 `stream:true` 只是 OpenAI SSE 协议兼容壳：
     - 网页回答完全结束并判稳
     - 解析工具块/构造完整 response
     - 再拆成 SSE chunk 返回
   - 不是逐 token 实时流。
   - 不实现真流式的原因：
     - 工具块必须在完整回答后才能可靠解析，提前增量会泄漏原始 `工具 X` 文本
     - pi 工具调用轮次本质上要等完整回答后执行工具
     - 当前 DOM 轮询每轮 clone + innerText 整段文本，长回答有开销；再额外做增量提取不划算
   - 后续如优化 DOM 性能，单独把 `waitAnswer` 换成页面内 `MutationObserver`，与 SSE 解耦。

5. **不做 MCP / 账号池**
   - 按用户要求明确排除。
   - profile 管理只做复用现有浏览器 profile，不做账号池调度。

6. **失败策略**
   - 找不到 tab、找不到续接会话、出现验证码、等待超时、非法配置等全部明确抛错。
   - 不静默新开 tab，不静默降级，不自动删除用户数据。

7. **格式错误兜底：暂不做（已记录，不实现）**
   - 决策：不自动重发、不偷偷纠错，也不加自动重试。原因：不可控（可能连着错两次、烧额度、
    拖时间），而且人看到原文后自己也能纠正。
   - 现状行为：解析不出工具调用就当最终文本返回（`finish_reason: stop`）。
   - 已想到的触发条件（仅记录，未实现）：
     1. 围栏语言标记是已声明工具名，但参数 JSON 解析失败或不是对象；
     2. ` ```json ` 代码块里是 `tool`/`name` 包套结构，但工具名不在声明列表（拼错）；
     3. 围栏没闭合但里面留着明显参数 JSON。
   - 已想到的兜底方案（仅记录，未实现）：
     - A 抛错不重发：返回 422 + 错误信息（带模型原文片段），让外部客户端决定重试或告知用户；
     - B 显式纠错轮（最多 1 次）：发中文纠错消息让模型重发，且纠错计数写进 supervisor status
       以便可见。因不可控，两条都不做。
   - 已做的只是解析器增强：` ```json {"tool":"read","arguments":{…}} ` 这种包套形状能还原成
     工具调用（工具名命中 + 参数是对象），见 `src/tool_format.ts` 的 `parseEnvelopeCall`。

### 真机压力测试（复杂爱心项目，5 轮完成）

- 任务：写 heart.py（心形公式画 60 列爱心）+ test_heart.py（unittest）+ 跑通测试 + 运行程序。
- 结果：5 轮工具循环全部成功，unittest `Ran 2 tests OK`，爱心输出正确，最终回答总结清楚。
- 过程中挖出两个真 bug（都已修）：
  1. `chatpage.normalizeAnswer` 在 `anchor_normalize: true` 时把每行连续空白折叠成 1 个空格，
     还把空括号 `()` 删掉 —— 工具块是 JSON（多行命令用 `\n` 转义），`\n` 后的 4 空格缩进被压成
     1 个，`heart.render()` 变成 `heart.render`，`f.read().strip()` 变成 `f.read.strip`。模型照着
     错代码跑，结果一路报错，开始绕路（base64/printf/删文件），最后崩格式吐 `<tool_call>` XML。
     修复：normalizeAnswer 只 trim，不动内容。回归测试在 `tests/browser_mock.test.ts`。
  2. 工具结果回灌裸贴文本会被站点 markdown 渲染吃掉缩进、把 `**` 当强调、把直引号排成弯引号，
     模型看到的是被改写的假结果。修复：结果放 markdown 代码块里（内容带 ``` 时自动加长围栏）。

## 4. 当前不足 / 已知问题

### 4.1 真机验证只完成 chatjimmy 对话（最高优先级仍是真机）

- 所有自动化测试仍基于本地 `MockChatSite` + 真实 Chrome headless。
- 已完成 `chatjimmy.ai` 真实网页对话冒烟（**不测工具**，该站点能力弱）：
  - 配置：`platform.jimmy.json`
  - 脚本：`npm run smoke:jimmy`（`scripts/smoke_jimmy_chat.ts`）
  - 结果：`/v1/models` 正常；非流式 `/v1/chat/completions` 200，`content = "你好"`，`finish_reason = stop`；`stream:true` SSE 200，增量最终文本 = `"收到"`，`[DONE]` 正常。
  - 站点首屏可能长时间停在 `Checking system status...`，因此该配置 `ready_timeout_ms = 60000`。
  - 当前站点地址栏不跳 `/chats/<uuid>`，`currentCid()` 为空，不落续接状态。
- 已完成 chatjimmy 多 tab / 多平台实战（`npm run smoke:jimmy:multi`，`scripts/smoke_jimmy_multi.ts`）：
  - 同一站点开两个 tab：`?slot=a` 和 `?slot=b`，分别映射平台 `jimmy-a` / `jimmy-b`
  - 并发请求两个平台：均 HTTP 200，两个 tab 各自只收到自己的 prompt，互不串会话
  - A 再发第二轮多轮对话：A 历史含两轮，B 不受影响
  - B 走 `stream:true` SSE：返回最终文本 + `[DONE]`
  - 验证限制：同一平台多个相同 URL tab 仍不支持（只取最后一个匹配 tab）；多平台需用可区分的 `page_url_contains`（如 query 参数）
  - 该站点回答质量弱且不稳定，只验证链路/路由/会话隔离，不断言语义正确性
- 已完成 chatjimmy 代码块区域抓取真机验证：
  - 回答同时含纯文字与 `<pre><code>` 代码块时，`assistantTexts()` 按 markdown 围栏保留，例如：` ```\nprint(466)\n``` ` 与普通文字分开
  - 行内 `<code>` 保留为反引号
  - `parseToolBlocks` 忽略 markdown 代码围栏内部的 `工具 ...` 行，避免代码示例被误判成工具调用
  - 站点回答不稳定：同样的 prompt 有时返回纯文本、有时返回 inline code、有时返回 fenced code block
- **已完成 New API 游乐场真机工具闭环**（`npm run smoke:newapi`，`scripts/smoke_newapi_tools.ts`）：
  - 站点：本机 New API v1.0.0-rc.51 的 `/playground`，模型固定 `agnes/agnes-3.0-flash`
  - 配置：`platform.newapi.json`（`textarea[name="message"]`、`button[type="submit"]`、`.is-assistant div[class*="is-user:dark"] > div.size-full.min-w-0.text-pretty`、`conversation_mode: "none"`、`done_selector: ".is-assistant time"`）
  - 第 1 轮：`POST /v1/chat/completions` 带 `tools` → HTTP 200，`finish_reason: "tool_calls"`，`bash {"command":"uname -s"}`
  - 外部执行 bash 得到 `Linux` → 第 2 轮带 `role=tool` 回灌 → HTTP 200，`finish_reason: "stop"`，最终文本「命令 `uname -s` 的执行结果为：Linux」
  - 该站点无会话 URL，`conversation_mode: "none"`（`currentCid` 返回空、`resume` 明确抛 `SessionLostError`）
  - 登录：`scripts/newapi_page.ts` 复用固定 profile（`/tmp/webpilot-newapi-profile`）；New API 登录有 429 限速，脚本遇 429 等待 60s 重试
- 仍需真机验证工具型平台（商汤等）：
  - 登录态页面
  - 实际输入框/contenteditable
  - 生成态指示与稳定判定
  - 回答区 DOM selector
  - 侧边栏标题续接
  - 真实 tool_calls 回灌闭环

### 4.1.1 真机踩到的三个真实缺陷（已修，旧 `工具 名称` + `key=value` 协议时期记录）

1. **网页模型不知道 OpenAI tools schema**：请求带 `tools` 时，网页侧只收到用户文本，模型不会自发输出工具块。
   → 新增 `src/tool_prompt.ts`，首轮把工具清单 + `工具 名称` + `key=value` 格式说明前置到网页 prompt（`tool_choice: "none"` 不注入）。
2. **单条 tool 结果裸回灌会被当成新用户消息**：实测 agnes-3.0-flash 收到裸 `Linux` 后重复发起同一个工具调用。
   → 单条结果也统一成老项目格式 `[工具结果 1/1] (id=...)` + 内容，带 tools 时再追加一行「请继续」提示。
3. **用户消息可见性判定太脆**：站点把输入按 markdown 渲染（`1. bash` 变成 `<ol>` 后 innerText 不带 `1.`），或折叠换行但保留 `1.`，两种形态都真实存在，直接字符串比对会永远不相等 → 整个请求超时。
   → `promptVariants()`：同时尝试「仅折叠空白」与「再剥掉行首 markdown 标记」两种归一化，任一命中即视为已出现。

### 4.2 自动续接未接线

- `SessionStateStore` 已保存 `cid/calls`，`PlaywrightChatPage.resume()` 已实现。
- 但 `TargetSupervisor` 启动/收到请求时不会自动调用 `resume(savedCid)`。
- 刷新页面、重启浏览器或回到首页后，会话状态仍停留在文件里，但不会自动切回。
- API 也没有指定/恢复会话的参数。

### 4.3 同平台多 tab 不支持

- 同一平台匹配到多个 tab 时只取最后一个。
- 没有多 tab 选择、路由、每 tab 独立会话能力。
- 多平台配置支持，但同平台多 tab 尚不支持。

### 4.4 回答等待的 DOM 开销（已部分优化）

- `TargetSupervisor` reconcile 改为事件驱动：CDP `context.on("page")` + `page.on("close" / "framenavigated")`
  立即触发（合并同一轮事件），默认不再 2s 轮询；`pollIntervalMs` 仅在显式配置时作为兜底。
- `waitAnswer` 的等待从 Node 侧 `sleep(poll_ms)` 改成页面内 MutationObserver：DOM 一有变化立刻醒，
  安静满 `poll_ms` 也醒（稳定性计数语义不变）；上传就绪等待同样改为 DOM 事件 + 超时。
- 仍存在的开销：每次醒来仍调用 `assistantTexts()` 序列化整段回答文本（回答越长约贵）。
  老项目那套「整段状态机放页面内、Node 只 await 一个 Promise」还没移植。

### 4.5 浏览器能力相比 AIweb2mcp 还缺

已从老项目补入：selector 候选、输入框兜底/最大面积选择、浮层关闭、CDP 拟人点击、全局输入锁、拟人打字抖动、登录态等待/检查、`done_text`/`answer_max_len`/`fallback_stable_rounds`/`anchor_normalize`、拖拽上传（含清旧附件/等完成态）、`profiles launch` 启动并等待 CDP。

仍未移植/未实现：

- 页面内 MutationObserver 等待（当前仍是 Node 轮询整段答案文本；长回答有 DOM 开销）
- 验证码人工处理（当前只检测并抛错，没有等待人工完成/恢复）
- 反指纹 STEALTH 注入（按此前红线不改 navigator，未注入）
- profile 文件锁（多进程共用同一 profile 时没有互斥）
- `new_chat` / 平台模型/搜索选项切换
- 文件上传只做到浏览器层方法；OpenAI API 尚未接收客户端附件/bundler
- `serve` 不会自动启动 Chrome；需要先 `profiles launch` 或用户自己开带 CDP 的 Chrome

### 4.6 OpenAI API 兼容边界

当前实现只覆盖 pi 直连所需的核心路径，仍有限制：

- 只取最后一条 user 文本，或末尾连续 tool 消息
- 不重放请求里的 system/assistant 历史（依赖网页会话自身上下文）
- `tools` 用于解析 schema 类型；解析出的工具名必须在请求的 `tools` 里，否则不算调用
- `tool_choice`：`none` 不发工具、`auto`/省略走全量工具、指定函数只暴露该工具、
  `required` 但模型没给工具调用时**明确 400**（不重发、不兜底）
- `parallel_tool_calls` 未做语义处理（网页一次吐几个代码块就是几个调用，不做限制）
- `model` 必须等于平台 key，没有模型别名
- usage 按字符估算（口径见 `docs/usage.md`），不是上游真实值
- 非文本 content parts（图片等）被忽略
- 错误码映射较粗：除限速 429 外，多数 WebPilotError 映射为 400
- `stream:true` 是合成 SSE（响应头 `x-webpilot-stream: synthetic` 标明），不是实时增量

### 4.7 Profile 启动与 serve

- `ProfileManager.launch()` / `launchArgs()` 已有；CLI 已有 `profiles launch --root <dir> <name> --port 9222 [--headless]`（会等 CDP 就绪）。
- `serve` 仍不会自动启动 Chrome：需先 `profiles launch` 或用户自己开好带 CDP 的 Chrome。
- 限速配置已接线：配置里的 `rate_limit.{max_rounds_per_day,platform_cooldown_s}` 和 CLI `--max-rounds-per-day` / `--platform-cooldown-s` 会传给 `TargetSupervisor`。

### 4.8 跨进程状态并发（已修）

- `src/file_lock.ts`：`FileMutex`（O_EXCL 锁文件 + 残留锁按 mtime 清理 + 超时报错）+ `atomicWriteFile`（临时文件 + rename）。
- `limits.json` 读改写与 `sessions/*.json` 写入都走文件锁 + 原子写；多个 serve 进程共用 state_dir 不再互相覆盖。
- 有并发写与残留锁的回归测试（`tests/infra_mock.test.ts`）。

## 5. 下一步建议（按优先级）

1. **真实平台联调（当前第一优先）**
   - 用真实 Chrome + 真实账号登录态跑：
     - 找到现有 tab
     - 发送文本
     - 等完整回答
     - 返回 tool_calls
     - 回灌 tool 结果
     - 最终回答
   - 修正平台配置和真实 selector；把验证结果写入文档。

2. ~~接入自动 resume~~（已做）
   - reconcile 新建运行时若发现「tab 停在平台首页 + 状态里有 cid + 非 none 模式」，自动 `page.resume(cid)`；
     页面自己已在某个会话时以页面为准，不把用户拽回去。
   - 续接失败（会话已不存在/无历史）→ 清掉失效 cid、记 `status().warn`，**不静默复用旧 cid**。
   - 关闭开关：`new TargetSupervisor({ autoResume: false })`；保持「cid 为空拒绝续接」的约束。

3. ~~优化 `waitAnswer` DOM 性能~~（已做：页面内 MutationObserver 唤醒 + Supervisor 事件驱动）
   - 剩余：每次醒来仍整段 `assistantTexts()` 序列化，老项目那套「状态机全放页面内、Node 只 await 一个 Promise」未移植。

4. ~~补齐失败路径测试~~（已做：API 失败路径、限速配置、tab 关闭/重开事件驱动、跨进程文件锁）

5. **按需补浏览器能力**
   - 登录态检测
   - 验证码人工处理/恢复
   - profile 启动命令与 `serve --profile`
   - 文件上传（确有平台需要再做）
   - 反指纹（遵循项目合规边界，不绕过站点风控）

6. **可选的 API 兼容增强**
   - ~~明确 `tools` 校验与错误返回~~（已做：工具名必须在请求 tools 里）
   - ~~token 估算/usage~~（已做：`src/usage.ts` + `docs/usage.md` + 账本）
   - 模型别名与多平台映射
   - 若未来真要做流式，只考虑“无 tools 的普通聊天”路径，并加开关；工具路径继续完整缓冲解析。

### 真机踩到的第三个真 bug：抓到「只有语言标签的代码块外壳」

- 现象：`S7`（SSE 工具轮）真机失败，API 返回 `content="bash"`、`finish_reason=stop`，没有 tool_calls。
- 根因：New API 游乐场渲染代码块分两步——气泡创建瞬间只有外壳（语言标签 `bash`），
  **完成标记 `time` 同时就出现了**，约 50ms 后正文才进 DOM。老逻辑「有完成标记就返回」
  正好抓在这 50ms 窗口里；把等待改成事件驱动（DOM 一变就醒）后命中概率大幅上升。
- 修法（两层）：
  1. 稳定判据改成**按时间**：文本要安静够 `poll_ms` 才算完成，不按采样次数数（唤醒可能只隔几毫秒）。
  2. 结构判据 `codeBlockShellPending()`：最后一个回答里存在「代码块容器（class 含 code/cm-/editor）
     但没有 `pre` / `.cm-content` 正文」→ 继续等，别把语言标签当答案。
- 回归测试：`tests/browser_mock.test.ts` 的「代码块外壳先出现、正文后渲染时不能把语言标签当答案」
  （mock 站点新增 `shellFirstMs` + `/api/flags`，外壳撑 2s；关掉守卫该用例必失败）。
- 实测：修复后 `SCENARIO=S7` 通过（工具轮 1 个调用、最终轮 5 字符增量）。

### 真机用起来以后的三件事（2026-12-23）

1. **设定不再每轮重发**：以前每个「用户新问题」的请求都会重发身份提示 + 工具说明（网页上下文里
   已经有这些东西，等于每轮都在跟模型强调规则）。现在按**这一页对话**判断：
   `ChatPage.setupState()` 扫用户行，看有没有身份标记 / 工具说明标记，
   `server.ts` 据此决定「两轮（身份+工具）/ 只补工具 / 只发用户的话」。
   真机日志里能直接看到 `设定[身份=已发 工具=已发]`。
2. **serve 加请求日志**：每轮一行 `→ 模型 流式 消息数 工具数 工具结果数 设定状态`、
   一行 `← 模型 耗时 回答字数 工具调用数`；`waitAnswer` 卡超过 10s 每 10s 打一行心跳
   （气泡数 / 文本长度 / 安静时长），卡在哪一步日志里看得见。
3. **可被上游网关转一道**：新增 `--host`（默认 127.0.0.1）和 `--no-usage`（响应里不带 usage，
   让 New API 自己数 token，用来对比口径）。New API 里建了渠道 `webpilot` →
   `http://192.168.31.204:8787`，模型 `newapi/agnes`。

### 真机前的体检脚本

`npm run preflight:newapi`（`scripts/preflight_newapi.ts`）：接管已有 Chrome，**只读**检查
CDP 连通、tab 是否在 `/playground`、登录态、当前模型、输入框/发送/清空按钮、
页面上已有回答条数、`limits.json`（每日轮次与冷却）、`usage.json`（累计账本）。
不发送任何消息，因此不烧额度；不通过就打印 `problems` 并以非 0 退出。

`S1–S10` 脚本已按新协议改：只暴露 `bash`、不传 `pollIntervalMs`（走生产默认的事件驱动 reconcile）、
断言 `usage.prompt_tokens > 0`、S10 增加「tool_choice 指定不存在的工具 → 400」。

## 真机 10 场景（New API 游乐场 / agnes-3.0-flash）

> 新协议（markdown 代码块 + bash-only + 渐进式暴露）下已**逐条真机重跑，10/10 通过**（一次一条，不串跑）：
>
> | 场景 | 结果 |
> |---|---|
> | S1 纯对话两轮 | 轮1 `第一轮完成`，轮2 原样引用上一句 |
> | S2 单工具闭环 | `uname -s` → `Linux`，回灌后 `stop` + `Linux` |
> | S3 两个 bash 块 | 2 个 tool_calls，输出 `A` / `ryzen5-5500u` |
> | S4 三轮工具循环 | 3 轮 tool_calls（1/2/3）→ 最终文本 |
> | S5 大输出回灌 | `seq 1 300`（1091 字符）→ 回答末行命中 300 |
> | S6 正文 + 工具块混合 | 1 个 tool_calls + 一句正文 |
> | S7 SSE 工具轮/最终轮 | 工具轮 1 个调用、最终轮 5 字符增量 |
> | S8 tool_choice=none | 不注入工具，`收到`，无 tool_calls |
> | S9 同平台并发 | 8.7s 内串行完成，两问都在页面上 |
> | S10 错误码 | 未知模型 404 / 空 messages 400 / 非法 tool_choice 400 |
>
> 期间修掉的真 bug 见上节「代码块外壳」；S1 有一次是模型自己复读了提问（模型波动，非代码问题），重跑通过。
>
> **这套场景已经收进离线 e2e 回归**：定义在 `scripts/scenarios.ts`（含每个场景网页侧应给的回答 `script`），
> 两个入口共用同一份：
> - `scripts/smoke_newapi_scenarios.ts` → `npm run test:browser`（真机，烧额度，`SCENARIO=S4` 逐条跑）
> - `tests/scenarios_e2e.test.ts` → 进 `npm test`（mock 网页 + 真 Chrome + 真 HTTP，约 25s，不烧额度）
>
> 所以以后改协议/改解析，先跑 `npm test` 就能知道场景有没有挂，不用再拿真机试错。

跑通前踩的两个坑，都是产品代码的 bug，不是脚本问题：

1. **`promptVisible` 拿整段文本当发送判据 → 死等超时。**
   站点 markdown 会改写用户消息（吃行、合并空白），渲染文本永远不等于原文，于是每个「工具结果回灌轮」
   都卡到 180s 超时，并触发平台 300s 冷却、连带后续场景全挂。
   改成**先看用户行数量是否增长**（消息真发出去了），文本比对只作兜底。
2. **「清空聊天历史」会弹 alertdialog 二次确认**，不点「清空」等于没清，下一个场景的前置全废。

约定（对齐 AIweb2mcp 的 CDP 模式）：

- 浏览器 detached 起、脚本退出后继续存活；下次运行直接 `connectOverCDP` 接管，**不再登录**
- 整个进程最多登录 1 次；profile 已有登录态就绝不登录（New API 登录按 IP 内存限速，反复登录打成 429）
- 场景之间只用页面「清空聊天历史」+「清空」，**绝不 reload**（reload 触发 refresh token 轮换 → 会话被撤 → 跳登录）
- 单场景调试：`SCENARIO=S4 npm run test:browser`
