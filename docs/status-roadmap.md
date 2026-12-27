# webpilot 设计与现状

> 当前实现的事实描述。基线 `master`，`npm test` 518 passed / 0 failed，`tsc` 干净。
> 记账口径见 [`usage.md`](usage.md)，网页侧协议见 [`对话格式.md`](对话格式.md)，
> 压缩与换会话见 [`压缩与轮换.md`](压缩与轮换.md)。

## 1. 定位与边界

真实网页大模型的 OpenAI 兼容网关，**纯 CLI + HTTP**。

```text
外部客户端(pi)
  → POST /v1/chat/completions（带 x-session-id）
  → webpilot 复用现有 Chrome tab，把文本发进网页聊天
  → 网页输出 markdown 代码块工具调用
  → 解析成 assistant.tool_calls 返回
  → 外部客户端执行工具
  → 下一次请求带 role=tool 结果 → 回灌网页
  → 循环到网页返回最终文本
```

**不做**：

| 不做 | 理由 |
|---|---|
| web 前端 / 管理台 | 纯 CLI 就够；状态文件都是人可读 JSON，`sessions` / `usage` 命令直接看 |
| MCP、账号池 | 明确排除 |
| 真流式正文（只流思考区） | 页面流式读到的是**渲染后**的文本，markdown 代码块在 DOM 里已经变成带标题和行号的代码框，围栏反引号不存在——分不出正文和命令，吐出去会把工具调用当正文重复一遍 |
| 页面内 fetch / 站点内部接口 | 红线：只走页面交互 |
| 登录站点后台、读它的日志、抓它的内部请求 | 红线：记账只算自己发出去和收回来的字 |
| 自己执行本地工具 | 工具在外部客户端执行 |
| 格式错误自动兜底 / 自动重发 | 只记录；纠正只做一次，且在浏览器里做 |

## 2. 一轮请求的状态机（`src/server.ts`）

1. 校验请求 → 取平台名（= 配置 key，必须等于 `model`）
2. `compactionKind(messages)` 判是不是压缩请求（`history` / `update` / `prefix`）
3. 会话 id：只认 `x-session-id`（格式 `/^[A-Za-z0-9._:-]{1,128}$/`，脏值报 `BAD_SESSION_ID`）；
   压缩请求没带 → 内容指纹排名绑定，唯一最高且 ≥1 条才绑，否则 `COMPACTION_UNBOUND`
4. 压缩后第一轮（消息里有 `<summary>`）→ `rotate`：清页面、作废账本、从 0 轮重开，
   摘要 + 最近对话文本 + 工具调用命令（不带工具结果）拼进开场
5. `setupState(platform, sessionId)` 定轮数，决定发什么：
   - `turns` 0→1：用户的话 + 身份提示（这一轮不给工具）
   - `turns` 1→2：工具说明（写死 bash）
   - `turns` ≥2：**只发用户的话**，设定一个字都不再发
6. 回答 → 解析 markdown 代码块 → `assistant.tool_calls`；混了外来写法 → 浏览器内纠正一次，
   还错就 `PROTOCOL_VIOLATION`（不无限重发）
7. `tool_choice: required` 但没给调用 → `TOOL_CHOICE_REQUIRED`（400，不兜底）

## 3. 会话身份（和“没有 session id 的年代”不同）

- 键 = `平台#x-session-id`；客户端没带才退回按平台粘。**一条账对应一个真会话，不靠时间猜。**
- 会话池 `state_dir/sessions.json` 存三样东西：
  1. **设定标记**（`setup.identity` / `setup.tools` + `turns`）：设定只发一次，绝不靠扫页面判断
  2. **上下文账**（`seed_tokens` / `sent_tokens` / `answer_tokens` / `context_tokens`，不变量成立）
  3. **压缩指纹**（每轮消息开头 40 字，`PROBE_CAP=2000`）+ **换会话标记** `pending_rotation[平台] = 会话id`
- 压缩请求不带 id 是 pi 的行为（`cacheRetention: "none"`），指纹是唯一的路，所以指纹必须留。
- 换会话标记挂**会话 id**不挂平台：只按平台记会把别人的会话清掉。

## 4. 浏览器层（`src/chatpage.ts` / `src/browser.ts` / `src/targets.ts`）

- `connectOverCDP` 接管现有 Chrome；按 `page_url_contains` 找 tab。**没有 tab 时自动开一个**
  （`autoOpenTabs`，默认开，照老项目 `hub._ensure_page_locked`；每平台每个进程只开一次，
  开了又被关掉就照常报 `BrowserError`「没有打开的 tab」）
- **不抢焦点**：`profiles launch` 起的浏览器一次性把窗口挪到屏幕外（CDP `Browser.setWindowBounds`
  left=99999，`windowState` 仍 normal），之后 `bringToFront` 只切 tab、不拉回用户眼前；
  接管用户的 Chrome 时一行窗口操作都不做
- **鼠标全局串行**：CDP 鼠标是浏览器全局状态，跨平台一把可重入锁（`ReentrantInputLock`）；
  轨迹是 12～22 步三次缓动 + ±1.5px 抖动 + 8～20ms 随机节奏，点不动时同坐标 CDP 按下/抬起
- 拟人打字：逐字随机间隔 + 长停 + 标点后多停；长文本/换行直接 `fill`；`fast_mode` 给 mock 用
- 验证码：默认抛 `CaptchaError`；`captcha_wait_s > 0` 时等人工处理完继续（每 2s 复查）
- 续接：侧边栏点击走拟人点击，点完等消息区真渲染出内容；`sessionAlive()` 判会话是否还活着
- 详见 [`浏览器运行.md`](浏览器运行.md)
- 同平台整轮串行（`KeyedMutex`）；reconcile 事件驱动（`page` / `close` / `framenavigated`），不轮询
- 发送判据：用户行数增长（站点 markdown 会改写文本，纯文本比对会死等）
- 回答等待：**整段状态机在页面里**（`src/page_wait.ts`，纯事件驱动：MutationObserver + 单次判稳定时器，无固定心跳）。
  DOM 锚定本轮 prompt、只认可见节点、代码块外壳未渲染不算完成、占位文本不算、完成文本只认本轮卡片、
  验证码优先返回；稳定按**时间**算。详见 [`浏览器运行.md`](浏览器运行.md)
- 截断检测：markdown 围栏不成对 → **只记日志警告**，照常返回（里面有什么就执行什么，模型看到结果自己修）；`answer_max_len` 配了而回答超长 → `ANSWER_TRUNCATED`（人配的硬上限）
- 代码块正文从 `cmTile.view.state.doc` 取（站点虚拟化只渲染视口附近的行）
- 清空会话：点「清空聊天历史」→ alertdialog 里点「清空」→ 等气泡归零；**绝不 reload**
  （reload 会走 refresh token 轮换 → 会话被撤 → 跳登录）
- 平台能力：`setOptions`（single/toggle 幂等切换）、`expandWebsearch` / `readWebsearchSources`、
  `thinkingText`（配了 `thinking_selectors` 才算进输出 token）、拖拽上传

## 5. 调度与账

- 每日轮次护栏 1000（`limits.json`）；跨进程文件锁 + 原子写。**没有失败冷却**（失败就报错，不自动停摆）
- `usage.json` 四字段 + `schema_version`；**逐轮记，抛错那轮也记**（回答按 0 算）
- 缓存前缀 = 我们自己逐轮累加的 `context_tokens`（不量 DOM：站点虚拟化、折叠、不渲染思考区，DOM 只能是下限）
- 失败一律显式：`BrowserError` / `SelectorError` / `SessionLostError` / `LoginExpiredError` /
  `CaptchaError` / `UploadError` / `RateLimitError` / `ANSWER_TRUNCATED` / `PROTOCOL_VIOLATION` /
  `COMPACTION_UNBOUND` / `BAD_SESSION_ID` / `TOOL_CHOICE_REQUIRED` / `NO_ANSWER_STARTED`
- 自愈分级（照老项目 `core/async_ask.py` `_HEALABLE` + `docs/platform-contract.md` B6）：
  `TIMEOUT` / `SEND_FAILED` / `NO_ANSWER_STARTED` → **整轮重试 1 次**（同一页重发，不循环）；
  配置错、验证码、掉登录、会话失效、协议违规一律不重试。
  老项目靠 `mark_unhealthy` + 新 page 真刷新；我们不许新开 tab、不许 reload，等价物是重发一遍。
- 站点只开了空的回答气泡（真机踩过）→ `first_answer_timeout_ms`（默认 20s）就报
  `NO_ANSWER_STARTED`，不用等满 `answer_timeout_ms`

## 6. CLI 命令面

```bash
node src/cli.ts serve --platform <p.json> --cdp <url> [--port] [--host] [--token] [--state-dir]
                        [--max-rounds-per-day] [--platform-cooldown-s] [--no-usage]
node src/cli.ts profiles list|create|inspect|launch --root <dir> [name] [--port] [--headless] [--visible]
node src/cli.ts sessions [list] --state-dir state [--platform k]
node src/cli.ts sessions clear --state-dir state (--platform k | --key 平台#会话id)
node src/cli.ts usage --state-dir state
node src/cli.ts parse <file>
```

HTTP 侧另有 `GET /v1/sessions`、`POST /v1/sessions/rebase`（对齐页面现量，四种口径）。

看客户端到底发了什么：启动时给 `WEBPILOT_CAPTURE_DIR` 就会把每个进来的 chat 请求
（头 + 原始 body）写成 `req-<时间>.json`，目录里只留最近 20 份。只抓我们收到的字，不碰站点。

```bash
WEBPILOT_CAPTURE_DIR=/tmp/webpilot-capture node src/cli.ts serve ...
```

## 7. 平台配置

`platforms/*.json` 10 家（豆包/DeepSeek/Kimi/通义/智谱/元宝/秘塔/商汤/文心/通义国际），
字段从老项目 `AIweb2mcp/platforms_data.json` 搬来，映射见 [`平台配置.md`](平台配置.md)。
配置校验：选择器不许出现 `text=` / `:has-text()` / `xpath=`（只认 CSS）、续接正则与地址模板自洽。

## 8. 测试

全部离线 mock（mock 网页 + 真 Chrome headless + 真 HTTP），541 条，约 50s：

`core` / `openai_more` / `tool_format_more` / `server_mock` / `browser_mock` / `infra_mock` /
`config_profiles_more` / `e2e_mock` / `usage_server` / `scenarios_e2e` / `sessions_api` /
`answer_guard` / `protocol_guard` / `compaction_guard` / `rotation` / `platforms_config`

`scripts/scenarios.ts` 的 10 个场景两份入口共用：`npm run test:browser`（真机烧额度）与
`tests/scenarios_e2e.test.ts`（进 `npm test`）。

## 8.5 错误面（HTTP 状态）

学老项目 AIweb2mcp 的稳定错误码契约（`code` 字段是下游分支依据，不解析中文文本）：

| 状态 | 含义 | 错误 |
|---|---|---|
| 400 | 客户端请求侧问题 | 协议跑偏（`PROTOCOL_VIOLATION`）、`TOOL_CHOICE_REQUIRED`、`COMPACTION_UNBOUND`、`BAD_SESSION_ID`、脏 `x-session-id` |
| 429 | 每日轮次护栏 | `RateLimitError` |
| 500 | 网关/网页侧失败（不是客户端请求错了） | `BrowserError` / `SessionLostError` / `CaptchaError` / `LoginExpiredError` / `UploadError` / `SelectorError` / `TIMEOUT` / `SEND_FAILED`（点了发送但页面没出现新气泡，6 秒内报，不干等超时） |

未知错误一律 500，**保留原消息**，不静默吞。

**强制停**：所有错误响应加 `x-should-retry: false` 头，不写 `retry-after`，message 不带可重试模式词（`server error`/`rate limit`/`timeout`/`overloaded`…）。下游 pi 收到就停，不退避、不重试。网关侧也不自动重发、不兜底。

## 9. 已知不足 / 下一步

1. **10 家平台只有配置，没有真机联调**（真机跑通过的只有 New API 游乐场 `agnes-3.0-flash`）。
   逐个过一遍：输入框、发送、稳定判定、回答区、续接、工具回灌。
2. ~~`answer_max_len` 截断与 `ANSWER_TRUNCATED` 的交互~~：已测（超长报错、围栏先验、没配/没超长正常返回）。
3. **换会话后第一次请求失败**（网页超时/限速）时状态是否一致，未验证。
4. **压缩后没再发正常请求**：标记会一直留着，等下一次正常请求才换会话，那时摘要可能已旧。
   要不要加“超时丢弃”未定。
5. **字符系数**：纯中文高估约 18%，带英文/数字低估约 25%（对 New API 实测）。调不调待定。
6. **pi 的 `contextWindow`**：`newapi/agnes` 没写，pi 默认 128000；要不要写死待定。
7. **`##` 标记从 DOM 取回会丢**（站点渲染成 `<h2>`，`innerText` 拿到裸标题）。
   要不要从 DOM 重建 markdown 待定。
8. **思考区默认不算**：只有平台配了 `thinking_selectors` 才进输出 token。
9. **真机还没跑过新状态机**：`npm test` 518 条全过（mock），但真站点的 DOM 锚定、
   验证码等待、续接等历史渲染都还没在真机上验证过。
10. `parallel_tool_calls` 无语义（网页一次吐几个就是几个）；`model` 没有别名；
   非文本 content parts 被忽略；`serve` 不自动启 Chrome（先 `profiles launch`）。
