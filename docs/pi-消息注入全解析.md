# pi 会注入什么消息、什么时候注入

> 依据：`/mnt/shared/ref-project/agent/pi` 源码（`packages/coding-agent/src/core/messages.ts`、`agent-session.ts`、`sdk.ts`）。
> 目的：webpilot 网关要知道 pi 发来的 `/v1/chat/completions` 里可能带哪些「非用户手打」的消息，避免误判。

## 1. 总览

pi 内部消息类型不止 `user/assistant/system/toolResult`。发给 provider 前会经过 `convertToLlm` 转换：

| 内部类型 | 转成 LLM 的 | 说明 |
|---|---|---|
| `system` | `system`（原样） | 系统提示，带结构化 sections |
| `user` | `user`（原样） | 用户手打 |
| `assistant` | `assistant`（原样） | 模型回复 |
| `toolResult` | `toolResult`（原样） | 工具执行结果 |
| `bashExecution` | `user` | `!` 命令的 bash 输出 |
| `custom` | `user` | 扩展通过 sendMessage 注入 |
| `branchSummary` | `user` | 从分支切换回来的摘要 |
| `compactionSummary` | `user` | 压缩后的交接摘要 |

## 2. 每种注入的触发时机

### 2.1 system（系统提示）
- **什么时候**：每次请求都在头部。
- **内容**：身份、工具声明、规则。`_rebuildSystemPrompt` 在工具变化时重建。
- **特殊投影**：
  - `forced system prompt`（`before_agent_start` 返回 `systemPrompt`）→ 投影到头部，原 system 折叠。
  - `hidden declarations`（`prepareLoadout` hook 隐藏工具）→ 工具声明投影里剔除。

### 2.2 user hints（用户输入的附加提示）
- **什么时候**：用户发消息带 hints（如 `@` 引用）。
- **注入方式**：`normalized.hints` 拼到用户文本后面（`prompt + "\n\n" + hints`）。
- **表现**：看起来是一条 user 消息，实际是「用户话 + hints」。

### 2.3 bashExecution（`!` 命令）
- **什么时候**：用户在输入框敲 `! command` 执行 bash。
- **注入方式**：转成 user 消息（`bashExecutionToText`）。
- **注意**：`excludeFromContext=true`（`!!` 前缀）的会被过滤掉。

### 2.4 custom（扩展注入）
- **什么时候**：扩展调用 `sendMessage()`。
- **注入方式**：转成 user 消息。

### 2.5 branchSummary（分支摘要）
- **什么时候**：会话树切换（从分支回来），`session_before_tree` 之后。
- **注入方式**：转成 user 消息，前缀 `The following is a summary of a branch that this conversation came back from:` + `<summary>`。
- **小众**：只在分支切换场景触发。

### 2.6 compactionSummary（压缩摘要）
- **什么时候**：用户手动发起压缩（或上下文溢出自动压缩）。
- **注入方式**：转成 user 消息，前缀 `The conversation history before this point was compacted into the following summary:` + `<summary>`。

### 2.7 pendingNextTurnMessages（下一轮注入）
- **什么时候**：扩展/内部逻辑预设的下一轮消息。
- **注入方式**：在用户消息之后追加。

## 3. webpilot 当前处理

| 注入形式 | webpilot 处理 | 状态 |
|---|---|---|
| system | 丢弃（`buildPagePrompt` 只取 user） | 有意（对话里只允许中文+代码块） |
| user（含 hints/bashExecution/custom） | 取最后一条 user 文本 | ✅ |
| assistant | 丢弃 | ✅ |
| toolResult | 回灌网页 | ✅ |
| compactionSummary | 识别 `<summary>` 前缀 → 换会话 | ✅ |
| branchSummary | **没认，当普通 user 文本** | ⚠️ 小众，不修 |
| pendingNextTurnMessages | 当普通 user 文本 | ⚠️ |

## 4. 缺口与决策

- **branchSummary**：小众，不修。文档记录。
- **system**：有意丢弃。
- **pendingNextTurnMessages**：当普通用户文本，暂不处理。

## 5. 一句话

pi 发给网关的消息里，**只有 user 和 toolResult 是我们需要回应的**；其余（system/assistant/custom/bashExecution/branchSummary/compactionSummary）要么丢弃、要么按前缀识别。branchSummary 是唯一没识别的小众注入。
