/**
 * pi 的压缩请求识别（照 agentline gateway-ts 的打法）。
 *
 * 识别到就**直接回空**给 pi：不往网页发、不换会话、不拼摘要、不写交接文件。
 * 会话身份只认 x-session-id（一家一页），压缩之后 pi 照常发下一轮请求。
 */
import { contentToString, type ChatMessage } from "./openai.ts";

const SUMMARY_MARKER = "You are a context summarization assistant.";
const SUMMARY_PROMPT = /conversation to summarize|NEW conversation messages to incorporate|earlier context from an ongoing conversation/;

/** 这一路请求是不是 pi 的压缩（摘要）请求。 */
export function isSummaryRequest(messages: ChatMessage[]): boolean {
  const first = messages[0];
  if (!first || first.role !== "system") return false;
  if (!contentToString(first.content).includes(SUMMARY_MARKER)) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    const text = contentToString(message.content);
    if (text !== "") return SUMMARY_PROMPT.test(text);
  }
  return false;
}
