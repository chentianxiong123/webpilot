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

## 缓存怎么算（2026-12-23 补，口径对齐老项目）

老项目 `AIweb2mcp` 的 `proxy/session.py:track_message`（commit `207bb68`）本来就是这套三字段：

```python
new_input  = estimate(input_text)                 # 本次新输入
output_tok = estimate(thinking + reply)           # 本次输出
prev_in, prev_out = s["new_input_tokens"], s["output_tokens"]
s["cached_tokens"] += prev_in + prev_out          # 之前累计的输入+输出 = 缓存前缀
```

后来老项目把这套删了（`6c8fb72`），定版文档写「缓存/前缀命中上游机制，网页版抓不到命中量」。
老项目那个理由（「网页版抓不到命中量」）在页面上**部分**不成立：页面上的气泡我们能数，
但被站点销毁/折叠的部分照样抓不到。所以这里把前缀当**下限**估，靠两条来源互补（见下），
不宣称精确。字段名对齐：

| 老项目 `sessions.json` | 这里 `usage.json` | 含义 |
|---|---|---|
| `new_input_tokens` | `tokens_fresh` | 这一轮新发进去的文本 |
| `cached_tokens` | `tokens_cached` | 之前就在网页里的上下文（模型每轮重读的部分） |
| `output_tokens` | `tokens_out` | 这一轮回答（含工具块） |
| 三者之和 | `tokens_in` | 计费的输入 = 缓存前缀 + 新鲜输入 |
| 每会话一份 | `by_conversation[cid]` | 按网页会话分项（老项目在 `sessions.json` 里按 sid 存） |

> `by_conversation` 只在有会话 id 的平台上有内容（URL 型，如商汤）；
> New API 游乐场 `conversation_mode: none`，拿不到 cid，所以只有总账和按平台账。

与老项目唯一的实现差异：老项目只靠「上一轮累计的输入+输出」推算前缀；这里**两条腿**——
DOM 现量 + 自己的累计值，取大的那个。

## 缓存具体怎么算

网页模型没有「缓存」这个概念，但它有等价物：**每轮都要把整段对话重读一遍**。
所以一轮的输入应该拆成两段：

| 字段 | 含义 | 怎么来 |
|---|---|---|
| `prompt_tokens` | 这一轮模型实际读到的全部输入 | 缓存前缀 + 这轮新发的文本 |
| `cached_tokens`（`prompt_tokens_details.cached_tokens`） | 发送之前网页里已经存在的上下文 | 发送前扫页面上所有用户行/回答行估算 |
| 新鲜输入 | 这轮真正新加进去的部分 | `prompt_tokens - cached_tokens` |
| `completion_tokens` | 这一轮回答 | 回答原文估算 |

要点：

- **前缀是下限，不是精确值**。DOM 量不到的东西（2026-12-23 纠正过一次错误结论）：
  站点卸载/虚拟化掉的旧气泡、折叠起来的代码块、不渲染的思考区、附件卡片背后的真实内容、
  以及**站点自己注入的系统提示**——这些网页模型都读了，我们一条都看不见。
- 所以取 `max(DOM 量出来的, 自己累计的)`：自己累计 = 上一轮前缀 + 这轮发出去的文本 + 这轮回答，
  它是「已知发送量」的下界，站点裁剪 DOM 时不会跟着掉。
- **只有页面被清空（DOM 里一条消息都没有）才归零**；只是被裁剪时继续用累计值兜底（宁可多算）。
- 结论：`cached_tokens` 是**低估**，`estimate_tokens` 的字符口径是**高估**，两个偏差方向相反，
  都别当账单用——它只用来限速、看趋势、跟网关的量做量级对比。
- **不数缓存就少算几百倍**：真机实测那页对话 24 行共 12,376 token，而单条新消息只有十几 token。
  以前只数新消息，等于把每轮的输入低估了三个数量级。
- 响应里按 OpenAI 兼容字段给 `prompt_tokens_details.cached_tokens`，
  New API 那边就会显示「缓存↓」。

账本 `usage.json` 相应多了 `tokens_cached`（老账本没这个字段，读的时候补 0）：
`tokens_in` 是**计费的输入**（含前缀重读），`tokens_cached` 是其中缓存命中的部分。
