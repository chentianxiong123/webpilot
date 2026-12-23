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
