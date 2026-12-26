# Token 记账口径

网页版上游不回传 `usage`。webpilot 在**返回响应时**按字符估算，口径沿用老项目 AIweb2mcp 的定版
（`AIweb2mcp/docs/token-accounting.md`），不另发明一套。

## 红线：只记自己的账

**不登录站点后台、不读它的日志、不抓它的内部请求。** 记账只有一个入口：我们自己发出去的字、
我们自己收回来的字，按系数累加。要准就调系数，不许去别人的系统里偷数。

## 估算系数

```
汉字（U+4E00–U+9FFF、U+3400–U+4DBF）：1.22 字 = 1 token
其余（英文/标点/数字/空格）：            1.6 字 = 1 token
结果 < 1 时保底 1，空串 = 0
```

- **高估口径**：system prompt、消息封装、词合并的开销拿不到，按正文估会系统性偏低，
  系数往「每 token 字符数偏小」一侧凑整，宁可多算不可漏算。
- 参考值：DeepSeek 约 0.6 字/汉字 token、Qwen 约 1.5 字/汉字 token。

实现只有一处：`src/usage.ts` 的 `estimateTokens` / `estimateUsage`，没有第二个记账入口。

## 三个字段怎么来

`prompt_tokens` = 这一轮**真正发给网页**的全部文本的估算。渐进式暴露下包括两句：

1. 第一句（用户原话 + 身份/深度思考/无工具）
2. 第二句（工具说明）

`completion_tokens` = 网页回答**原文**的估算，工具块也算在内（它就是模型吐出来的东西）。

`total_tokens` = 两者相加。

## 累计账本（可选）

`serve` 启动时会给 `OpenAiServer` 一个 `UsageLedger`，每轮问答累加到 `state_dir/usage.json`：

```json
{
  "schema_version": 1,
  "message_count": 6,
  "tokens_in": 7,
  "tokens_out": 4,
  "by_platform": {
    "newapi": { "message_count": 6, "tokens_in": 7, "tokens_out": 4 }
  }
}
```

- 一轮问答 = 一条 prompt + 一条回答，`message_count` 加 2。
- `schema_version` 跟着账本走（照老项目归档的做法：字段只增不改语义，改口径要升版本号）。
  老账本没有这个字段，读进来当 1，下次落盘补上。
- 读改写走 `FileMutex` + 原子写，多个 `serve` 进程共用同一 `state_dir` 不会互相覆盖。
- **写账本失败不抛**（统计不该毁掉已经拿到的回答），记 `state_dir/errors.jsonl`。

## 账要记「花掉的」，不是「成功的」

一次请求里可能问网页好几轮（身份提示、工具说明、协议纠正），**每一轮单独记一笔**，
而且**抛错的那一轮也记**：`PROTOCOL_VIOLATION`、`TOOL_CHOICE_REQUIRED`、回答截断、超时、
会话丢失——这些都已经烧了上游 token。

- 抛错那一轮的回答按 0 算（宁少不多，不造账），发进去的字照记。
- 同一请求里第 2 轮起的缓存前缀 = 页面原有上下文 + 前几轮发进去的 + 前几轮答出来的。
- 响应里的 `usage` 给的是**最后一轮**的数（客户端下一轮要重读的就是它）。

会话池那边同步：`send` 成功但 `waitAnswer` 抛错时，这一轮的发进去的量照样进
`context_tokens`，否则之后每轮的 `cached_tokens` 都会偏低。

## 重置：归档再归零，不是删

「账要记花掉的」说的是**不能把已发生的消耗抹成没发生**。测试要干净基线时，正确做法是
**归档旧账再归零**：

```bash
mv state/usage.json state/usage.bak-<时间>.json   # 旧的留着
# 然后写一份空账：message_count/tokens_* 全 0，by_platform/by_conversation 空
```

生产里不做这件事；调试/真机测之前做一次，不然新测的数字会被上一轮的烧号淹没。

## 明确不估算的部分

| 不算的 | 理由 |
|---|---|
| 缓存/前缀命中 | 上游机制，网页版抓不到 |
| 检索注入的搜索结果 | 正文抓回后已含于消息正文 |
| 思考区单列 | 并进 `completion_tokens`，不拆字段（平台配了 `thinking_selectors` 才真算；没配就是不算，选择器不猜） |
| 图片等非文本 content | 网页侧拿不到像素的 token 量 |

## 与限速的关系

每日轮次默认 1000（护栏，不是业务限额），撞上了报
`平台 X 今日轮次已达上限 N`；计数在 `state_dir/limits.json`，要清零就把 `daily` 置空。

`rate_limit.max_rounds_per_day` 按**轮次**卡，不按 token 卡；账本只用于观察消耗，
两者互不影响。

## 口径对比：跟 New API 自己数的比一比

`serve --no-usage` 时响应里不带 usage，上游网关（New API 走 tiktoken 一类）会自己数一遍；
我们的估算照旧记在 `state_dir/usage.json`。两边一比就知道口径偏在哪。

真机实测（New API v1.0.0-rc.51 → webpilot → 游乐场 agnes-3.0-flash）：

| 场景 | New API 数出来 | 我们估算 | 差异 |
|---|---|---|---|
| 问："用一句话说明 TCP 和 UDP 的区别" | prompt 20 / completion 34 | prompt 15 / completion 40 | prompt 偏低、completion 偏高 |

结论（与口径定义一致）：

- **纯汉字回答**：我们按「1.22 字 1 token」估，比真实 tokenizer 略**偏高**（真实 tokenizer 对常见词有合并）。
- **带英文/数字的提问**：我们按「1.6 字符 1 token」估，比真实**偏低**（`TCP`、`UDP`、空格、标点都算得便宜）。

所以它是**高估不低估**的近似：用来限速、看趋势够用，别拿它当账单。
要跟网关对比就 `serve --no-usage`，然后对照 `usage.json` 的增量。

## 缓存前缀：自己的流水账（口径在自己手里）

网页模型没有「缓存」，但它有等价物：**每轮都要把整段对话重读一遍**。
所以每轮的输入 = 之前所有轮次的「发进去的 + 答出来的」，这一部分就是缓存前缀。

**这个量必须自己记，不能去量页面**：站点会卸载旧气泡、虚拟化长列表、折叠代码块、
不渲染思考区、注入它自己的系统提示——DOM 是残的，量出来只能是下限，而且越聊越不准。
计费口径在自己手里：我们发进去的每一段文本、收回来的每一条回答，都是自己产生的，
逐轮累加就是网页模型这一轮真正重读的上下文。

实现：`src/sessions.ts` → `state_dir/sessions.json`（键 = `平台#会话id`，一条账对应一个真会话）

```json
{
  "sessions": {
    "newapi/agnes#01a23ad0": {
      "platform": "newapi/agnes", "session_id": "01a23ad0", "cid": "c0ffee12",
      "turns": 12, "calls": 12,
      "setup": { "identity": true, "tools": true },
      "seed_tokens": 3528, "context_tokens": 41235,
      "sent_tokens": 15745, "answer_tokens": 25490,
      "log": [ { "at": "...", "sent_chars": 42, "sent_tokens": 21,
                 "answer_chars": 120, "answer_tokens": 60 }, ... ]
    }
  }
}
```

| 字段 | 含义 |
|---|---|
| `context_tokens` | `seed_tokens + sent_tokens + answer_tokens`（不变量），**下一轮的缓存前缀就是它** |
| `seed_tokens` | 基线：我们开始记之前页面里已有的内容（接手时量一次，之后不动） |
| `sent_tokens` | 所有发进去的文本（用户的话 / 身份提示 / 工具说明 / 工具结果回灌） |
| `answer_tokens` | 所有收回来的回答（含工具块、含配了选择器时读到的思考区） |
| `log` | 逐轮流水（最近 200 轮），每一笔都能对账 |

`node src/cli.ts sessions --state-dir state` 直接看这些数；`usage` 命令看总账。

一轮的四个数（写进 `usage.json` 与响应里的 `usage`）：

| 字段 | 公式 |
|---|---|
| `cached_tokens`（`prompt_tokens_details.cached_tokens`） | 这一轮开始前的 `context_tokens` |
| `tokens_fresh` | 这一轮发进去的文本 |
| `prompt_tokens`（`tokens_in`） | `cached + fresh` |
| `completion_tokens`（`tokens_out`） | 这一轮回答 |

**归零规则**（重开一份流水账，只由会话池决定，**不看 DOM 条数**）：

1. 会话 id 变了（换了会话）；
2. 页面回到首页（cid 没了 = 开了新会话）。

> 早先版本用「页面一条消息都没有了」判清空，这条已废：站点会**虚拟化**（只渲染最近
> 十几个气泡，加新的删旧的），条数时多时少，拿它判断就会每问两句当成新会话。

另外还有一条**一次性**的补救：流水账为空、但页面上已经有历史（你手动聊过，或换个进程接手），
就用页面量出来的**下限**当起点，文件里记 `"seeded": true` 留痕。之后一律纯自己累计。

> 除了这两处（判空、一次性种子），计量完全不看 DOM。

字段名与老项目 `proxy/session.py:track_message`（commit `207bb68`）对齐：

| 老项目 `sessions.json` | 这里 | 含义 |
|---|---|---|
| `new_input_tokens` | `tokens_fresh` / `sent_tokens` | 这一轮新发进去的 |
| `cached_tokens` | `tokens_cached` / `context_tokens` | 之前就在网页里的（模型每轮重读） |
| `output_tokens` | `tokens_out` / `answer_tokens` | 这一轮回答 |

老项目后来把这套删了（`6c8fb72`），理由是「网页版抓不到命中量」——它指的是**上游的命中量**。
我们这里记的是**自己发出去的量**，不需要问上游，所以这个理由不适用。
真正的盲区只剩两个，且都不归我们管：站点自己的系统提示、折叠不渲染的思考区。

结论：这是「我们这一侧的精确账」（发出去多少、收回来多少，一笔一笔都在 `log` 里），
不是上游 tokenizer 的账单；字符系数本身仍偏「高估」（见开头）。用来限速、看趋势、跟网关对量级。

## 基线对齐：/v1/sessions 与 /v1/sessions/rebase

页面现量只能当**下限**：站点会把老气泡裁掉不渲染。所以基线口径是「自己逐轮累计」，
页面量出来的数单独留痕，不覆盖累计值。

```bash
# 看账（每个平台一条）
curl -s localhost:8787/v1/sessions -H 'authorization: Bearer webpilot'

# 对齐基线，四种口径
curl -s -X POST localhost:8787/v1/sessions/rebase -H 'authorization: Bearer webpilot' \
     -H 'content-type: application/json' -d '{"mode":"max"}'
```

| `mode` | 行为 |
|---|---|
| `max`（默认） | `context_tokens = max(自己累计, 页面现量)`——只增不减 |
| `page` | 强制按页面现量（下限，站点裁剪时会偏小） |
| `turns` | 保持自己累计不动（只刷新 `page_tokens`） |
| `set` | 人工给定：`{"mode":"set","tokens":3720}` |

每次对齐都会把页面现量写进 `page_tokens` 留痕。

### 一次实测对照（2026-12-23）

| 来源 | 数 | 说明 |
|---|---|---|
| `seed_tokens` | 3,528 | 接手那一刻页面量的一次（之后不再改） |
| `sent_tokens` | 317 | 7 轮逐笔累加的发进去的量 |
| `answer_tokens` | 238 | 7 轮逐笔累加的收回来的量 |
| `context_tokens` | 4,083 | = `seed + sent + answer`（不变量，有测试） |
| `page_tokens` | 1,739 | 页面**现量**：站点裁掉旧气泡后只剩这么多，只能当下限 |
| New API `prompt_tokens` | 3,667 / 3,559 | 网关直接采信我们响应里的 `usage`，所以等于我们自己的数 |
| New API `completion_tokens` | 92 / 53 | 与我们记的 `answer_tokens` **完全一致** |

不变量写死在代码和测试里：`context_tokens == seed_tokens + sent_tokens + answer_tokens`。
`rebase` 改的是 `seed_tokens`（基线），已经发出去的流水一笔都不会被抹掉。

结论：输出侧对得上；输入侧 New API 用的是我们的数，页面现量是裁剪后的下限，
所以 `context_tokens` 才是唯一前后一致的基线。
