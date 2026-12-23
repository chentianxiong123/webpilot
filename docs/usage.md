# Token 记账口径

网页版上游不回传 `usage`。webpilot 在**返回响应时**按字符估算，口径沿用老项目 AIweb2mcp 的定版
（`AIweb2mcp/docs/token-accounting.md`），不另发明一套。

## 估算系数

```
汉字（U+4E00–U+9FFF、U+3400–U+4DBF）：1 字 = 1 token
其余（英文/标点/数字/空格）：            2 字 = 1 token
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
  "message_count": 6,
  "tokens_in": 7,
  "tokens_out": 4,
  "by_platform": {
    "newapi": { "message_count": 6, "tokens_in": 7, "tokens_out": 4 }
  }
}
```

- 一轮问答 = 一条 prompt + 一条回答，`message_count` 加 2。
- 读改写走 `FileMutex` + 原子写，多个 `serve` 进程共用同一 `state_dir` 不会互相覆盖。
- **写账本失败不抛**（统计不该毁掉已经拿到的回答），记 `state_dir/errors.jsonl`。

## 明确不估算的部分

| 不算的 | 理由 |
|---|---|
| 缓存/前缀命中 | 上游机制，网页版抓不到 |
| 检索注入的搜索结果 | 正文抓回后已含于消息正文 |
| 思考区单列 | 并进 `completion_tokens`，不拆字段 |
| 图片等非文本 content | 网页侧拿不到像素的 token 量 |

## 与限速的关系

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

- **纯汉字回答**：我们按「1 字 1 token」估，比真实 tokenizer 略**偏高**（真实 tokenizer 对常见词有合并）。
- **带英文/数字的提问**：我们按「2 字符 1 token」估，比真实**偏低**（`TCP`、`UDP`、空格、标点都算得便宜）。

所以它是**高估不低估**的近似：用来限速、看趋势够用，别拿它当账单。
要跟网关对比就 `serve --no-usage`，然后对照 `usage.json` 的增量。

## 缓存前缀：自己的流水账（口径在自己手里）

网页模型没有「缓存」，但它有等价物：**每轮都要把整段对话重读一遍**。
所以每轮的输入 = 之前所有轮次的「发进去的 + 答出来的」，这一部分就是缓存前缀。

**这个量必须自己记，不能去量页面**：站点会卸载旧气泡、虚拟化长列表、折叠代码块、
不渲染思考区、注入它自己的系统提示——DOM 是残的，量出来只能是下限，而且越聊越不准。
计费口径在自己手里：我们发进去的每一段文本、收回来的每一条回答，都是自己产生的，
逐轮累加就是网页模型这一轮真正重读的上下文。

实现：`src/transcript.ts` → `state_dir/transcripts/<platform>.json`

```json
{
  "platform": "newapi/agnes",
  "cid": "c0ffee12",
  "turns": 12,
  "context_tokens": 41235,
  "sent_tokens": 15745,
  "answer_tokens": 25490,
  "log": [ { "at": "...", "sent_chars": 42, "sent_tokens": 21,
             "answer_chars": 120, "answer_tokens": 60 }, ... ]
}
```

| 字段 | 含义 |
|---|---|
| `context_tokens` | `sent_tokens + answer_tokens`，**下一轮的缓存前缀就是它** |
| `sent_tokens` | 所有发进去的文本（用户的话 / 身份提示 / 工具说明 / 工具结果回灌） |
| `answer_tokens` | 所有收回来的回答（含工具块） |
| `log` | 逐轮流水（最近 200 轮），每一笔都能对账 |

一轮的四个数（写进 `usage.json` 与响应里的 `usage`）：

| 字段 | 公式 |
|---|---|
| `cached_tokens`（`prompt_tokens_details.cached_tokens`） | 这一轮开始前的 `context_tokens` |
| `tokens_fresh` | 这一轮发进去的文本 |
| `prompt_tokens`（`tokens_in`） | `cached + fresh` |
| `completion_tokens`（`tokens_out`） | 这一轮回答 |

**归零规则**（两种，都会重开一份流水账）：

1. 页面一条消息都没有了（用户点了「清空聊天历史」）；
2. 会话 id 变了（换了会话）。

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
