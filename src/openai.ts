/** OpenAI Chat Completions 兼容类型与构造器。 */
import type { OpenAiToolCall, ToolDefinition } from "./tool_format.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  name?: string;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
}

export interface ChatCompletionChoice {
  index: number;
  message: ChatMessage;
  finish_reason: "stop" | "tool_calls" | "length" | null;
}

export interface ChatCompletionResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: ChatCompletionChoice[];
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export function assistantToolCallsMessage(toolCalls: OpenAiToolCall[], content = ""): ChatMessage {
  return { role: "assistant", content, tool_calls: toolCalls };
}

export function toolResultMessage(toolCallId: string, content: string): ChatMessage {
  return { role: "tool", tool_call_id: toolCallId, content };
}

export function makeChatCompletion(
  model: string,
  message: ChatMessage,
  finishReason: ChatCompletionChoice["finish_reason"] = message.tool_calls?.length ? "tool_calls" : "stop",
  usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
): ChatCompletionResponse {
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  };
}

export function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "user" && typeof message.content === "string") return message.content;
  }
  return "";
}

export function lastToolMessages(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== "tool") break;
    out.push(message);
  }
  return out.reverse();
}
