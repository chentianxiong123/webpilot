/** 多 tool_calls 执行与结果组装，遵守 OpenAI tool_call_id 契约。 */
import type { ChatMessage } from "./openai.ts";
import { ToolError } from "./errors.ts";
import { parseOpenAiToolArguments, type OpenAiToolCall } from "./tool_format.ts";

export interface ToolExecutionResult {
  tool_call_id: string;
  name: string;
  content: string;
  is_error: boolean;
}

export type ToolExecutor = (name: string, args: Record<string, unknown>) => Promise<string>;

function isSideEffectFree(name: string): boolean {
  return name.toLowerCase() === "read";
}

/** 读取类可并行；有副作用的工具严格按数组顺序串行。 */
export async function executeToolCalls(
  calls: OpenAiToolCall[],
  execute: ToolExecutor,
): Promise<ToolExecutionResult[]> {
  const results = new Array<ToolExecutionResult>(calls.length);
  let i = 0;

  while (i < calls.length) {
    if (isSideEffectFree(calls[i]!.function.name)) {
      let end = i;
      while (end < calls.length && isSideEffectFree(calls[end]!.function.name)) end += 1;
      const batch = calls.slice(i, end);
      const settled = await Promise.allSettled(batch.map(async (call) => {
        const args = parseOpenAiToolArguments(call);
        return await execute(call.function.name, args);
      }));
      for (let offset = 0; offset < batch.length; offset += 1) {
        const call = batch[offset]!;
        const outcome = settled[offset]!;
        results[i + offset] = outcome.status === "fulfilled"
          ? { tool_call_id: call.id, name: call.function.name, content: outcome.value, is_error: false }
          : { tool_call_id: call.id, name: call.function.name, content: errorText(outcome.reason), is_error: true };
      }
      i = end;
      continue;
    }

    const call = calls[i]!;
    try {
      const args = parseOpenAiToolArguments(call);
      const content = await execute(call.function.name, args);
      results[i] = { tool_call_id: call.id, name: call.function.name, content, is_error: false };
    } catch (error) {
      results[i] = { tool_call_id: call.id, name: call.function.name, content: errorText(error), is_error: true };
    }
    i += 1;
  }
  return results;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function resultsToToolMessages(results: ToolExecutionResult[]): ChatMessage[] {
  return results.map((result) => ({
    role: "tool",
    tool_call_id: result.tool_call_id,
    content: result.content,
  }));
}

/** 校验每条 assistant tool_call 恰好有一个 tool 结果，且没有未知/重复 id。 */
export function assertToolResultsComplete(calls: OpenAiToolCall[], messages: ChatMessage[]): void {
  const expected = new Set(calls.map((call) => call.id));
  if (expected.size !== calls.length) throw new ToolError("assistant tool_calls 中存在重复 id");
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const id = message.tool_call_id;
    if (!id) throw new ToolError("tool 消息缺少 tool_call_id");
    if (!expected.has(id)) throw new ToolError(`未找到 tool_call_id: ${id}`);
    if (seen.has(id)) throw new ToolError(`重复的 tool_call_id: ${id}`);
    seen.add(id);
  }
  for (const id of expected) {
    if (!seen.has(id)) throw new ToolError(`缺少 tool 结果: ${id}`);
  }
}

/** 按 assistant tool_calls 的顺序取结果，保证回传顺序稳定。 */
export function orderToolMessages(calls: OpenAiToolCall[], messages: ChatMessage[]): ChatMessage[] {
  assertToolResultsComplete(calls, messages);
  const byId = new Map(messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id!, m]));
  return calls.map((call) => byId.get(call.id)!);
}
