/**
 * 注入防护：pi 会把多种「非用户手打」的消息转成 user 角色发给网关。
 * 这些消息如果原样进网页，会污染设定、伪造工具调用、错记账本。
 *
 * 已知识别（按内容前缀/格式）：
 * - compactionSummary：压缩交接摘要（前缀 + <summary>）
 * - branchSummary：分支摘要（前缀 + <summary>）
 * - bashExecution：`!` 命令输出（Ran `command` 开头）
 *
 * 无法识别（无固定格式）：
 * - custom（扩展 sendMessage 注入）
 * - pendingNextTurnMessages（下一轮注入）
 * - user hints（拼在用户文本里，无法分离）
 *
 * 策略：已知注入**跳过**（不进网页），记日志；未知注入当用户文本。
 * 不抛错——注入不是客户端请求错，阻断正常请求反而更糟。
 */

/** 压缩交接摘要前缀（pi messages.ts COMPACTION_SUMMARY_PREFIX）。 */
const COMPACTION_PREFIX = "The conversation history before this point was compacted into the following summary:";

/** 分支摘要前缀（pi messages.ts BRANCH_SUMMARY_PREFIX）。 */
const BRANCH_PREFIX = "The following is a summary of a branch that this conversation came back from:";

/** bash 执行输出格式（pi messages.ts bashExecutionToText）：Ran `command` 开头。 */
const BASH_EXEC_PREFIX = "Ran `";

export type InjectionKind = "compaction" | "branch" | "bashExecution";

/** 识别已知的自动注入消息；返回注入类型或 null。 */
export function detectInjection(text: string): InjectionKind | null {
  if (text.startsWith(COMPACTION_PREFIX)) return "compaction";
  if (text.startsWith(BRANCH_PREFIX)) return "branch";
  if (text.startsWith(BASH_EXEC_PREFIX)) return "bashExecution";
  return null;
}

/** 是否是已知的自动注入消息。 */
export function isInjected(text: string): boolean {
  return detectInjection(text) !== null;
}
