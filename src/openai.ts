/** OpenAI Chat Completions 兼容类型与构造器。 */
import type { OpenAiToolCall, ToolDefinition } from "./tool_format.ts";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail?: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ContentPart[] | null;
  name?: string;
  tool_calls?: OpenAiToolCall[];
  tool_call_id?: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  tools?: ToolDefinition[];
  tool_choice?: "none" | "auto" | "required" | { type: "function"; function: { name: string } };
  parallel_tool_calls?: boolean;
  temperature?: number;
  max_tokens?: number;
  response_format?: Record<string, unknown>;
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
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** OpenAI 兼容字段：缓存命中的 prompt 部分（New API 的「缓存↓」就是它）。 */
    prompt_tokens_details?: { cached_tokens: number };
  };
}

export function assistantToolCallsMessage(toolCalls: OpenAiToolCall[], content: string | null = null): ChatMessage {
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

export function contentToString(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function lastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "user") {
      const text = contentToString(message.content);
      if (text !== "") return text;
    }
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

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: "assistant";
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: "stop" | "tool_calls" | "length" | null;
  }>;
  usage?: ChatCompletionResponse["usage"];
}

export function toSseEvent(chunk: ChatCompletionChunk | "[DONE]"): string {
  return `data: ${chunk === "[DONE]" ? "[DONE]" : JSON.stringify(chunk)}\n\n`;
}

/**
 * 非标准事件：流中途出错时吐的 `{"error":…}`，以及 finish_reason 里带自己的错误码。
 * 不走 `ChatCompletionChunk` 类型——OpenAI 协议里没有这两种形状，但流已经开始了，
 * 不告诉下游「为什么断」，下游只会报一句“流没了”。
 */
export function toSseRawEvent(payload: unknown): string {
  return `data: ${typeof payload === "string" ? payload : JSON.stringify(payload)}\n\n`;
}

/** 把一个完整响应拆成 OpenAI 标准 SSE 流（role → content/tool_calls → finish → usage? → [DONE]）。 */
export function streamCompletionEvents(
  response: ChatCompletionResponse,
  includeUsage = false,
): ChatCompletionChunk[] {
  const base = { id: response.id, object: "chat.completion.chunk" as const, created: response.created, model: response.model };
  const choice = response.choices[0]!;
  const chunks: ChatCompletionChunk[] = [];

  chunks.push({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });

  const text = contentToString(choice.message.content);
  if (text !== "") {
    chunks.push({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
  }

  for (const [index, call] of (choice.message.tool_calls ?? []).entries()) {
    chunks.push({
      ...base,
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.function.name, arguments: "" } }] },
        finish_reason: null,
      }],
    });
    chunks.push({
      ...base,
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index, function: { arguments: call.function.arguments } }] },
        finish_reason: null,
      }],
    });
  }

  chunks.push({
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
    ...(includeUsage ? { usage: response.usage } : {}),
  });
  return chunks;
}

export function makeOpenAiError(message: string, type = "invalid_request_error", code: string | null = null): {
  error: { message: string; type: string; code: string | null };
} {
  return { error: { message, type, code } };
}
