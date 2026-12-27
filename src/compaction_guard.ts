import { createHash } from "node:crypto";
import { isInjected } from "./injection_guard.ts";

/**
 * pi 的压缩请求识别。
 *
 * pi 压缩时发 1～2 个请求（实测）：
 *   历史摘要   —— 把老对话压成一段
 *   turn-prefix —— 切点落在一轮对话中间时，把这一轮前半段单独压
 *   更新摘要   —— 已有旧摘要时，和新的合起来
 *
 * 三种请求 `messages[0]` 都是同一句 system 提示词，靠最后一条 user 的话区分。
 * 而且它们**都不带 x-session-id**：pi 那边 `cacheRetention: "none"`，亲和头直接不挂。
 */
export type CompactionKind = "history" | "prefix" | "update";

const SUMMARIZER = "You are a context summarization assistant.";
// 措辞取自 pi 源码 compaction.js:414-457（别凭印象写，这两个容易对调）：
//   UPDATE_SUMMARIZATION_PROMPT      = "The messages above are NEW conversation messages to incorporate…"
//   TURN_PREFIX_SUMMARIZATION_PROMPT = "The messages above are earlier context from an ongoing conversation…"
//   SUMMARIZATION_PROMPT             = "The messages above are a conversation to summarize."
const UPDATE_HINT = /NEW conversation messages to incorporate/;
const PREFIX_HINT = /earlier context from an ongoing conversation/;
const HISTORY_HINT = /conversation to summarize/;

/** content 可能是字符串，也可能是 parts 数组（pi 的图片/文本混排）。 */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        const obj = part as Record<string, unknown> | null;
        if (obj && typeof obj.text === "string") return obj.text;
        return JSON.stringify(part ?? "");
      })
      .join("\n");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

export function compactionKind(messages: ReadonlyArray<{ role: string; content?: unknown }>): CompactionKind | null {
  const first = messages[0];
  if (!first || first.role !== "system") return null;
  // 定盘的是这条 system：pi 压缩专用，普通对话不会有它。
  if (!textOf(first.content).includes(SUMMARIZER)) return null;
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return null;
  // 再按最后一条 user 的话分类（实测首压用的是 "earlier context from an ongoing conversation"）。
  const body = textOf(lastUser.content);
  if (UPDATE_HINT.test(body)) return "update";
  if (PREFIX_HINT.test(body)) return "prefix";
  if (HISTORY_HINT.test(body)) return "history";
  return "history";
}

/**
 * 压缩请求长什么样（实测）：
 *
 *   messages[0] = system "You are a context summarization assistant. ..."
 *   messages[1] = user   [{"type":"text","text":"# Conversation\n[User]: 第3轮。…\n…"}]
 *
 * 也就是**整段历史被序列化成一条巨大的 user 消息**，一条一条的原文被 `[User]: ` 这类
 * 前缀包在同一个字符串里。所以按「整条消息算 hash」永远对不上——只能按**子串**找。
 */
const PROBE_CHARS = 40;
const MIN_PROBE_CHARS = 12;

/**
 * 从客户端发来的消息里取指纹：每条取开头一小段原文。
 * 太短的不取（"收到""继续"这种，哪个会话里都可能有，取了就是误绑）。
 * 只取 user / assistant / tool，不取 system（那是 pi 的固定提示词，每个会话一样）。
 */
export function probesOf(messages: ReadonlyArray<{ role: string; content?: unknown }>): string[] {
  const out = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") continue;
    const text = textOf(message.content).trim();
    if (text.length < MIN_PROBE_CHARS) continue;
    out.add(text.slice(0, PROBE_CHARS));
  }
  return [...out];
}

/** 压缩请求里那段被序列化的历史（整条 blob）。 */
export function compactionBlob(messages: ReadonlyArray<{ role: string; content?: unknown }>): string {
  return messages
    .filter((message) => message.role !== "system")
    .map((message) => textOf(message.content))
    .join("\n");
}

/**
 * 绑定判定的下限：一条就够——短会话（只聊了一轮）本来就只有一条够长的指纹。
 * 防误绑靠的不是这个数，是「唯一最高」：并列就报错，不挑。
 */
export const MIN_FINGERPRINT_HITS = 1;

export type SessionPick =
  | { kind: "hit"; sessionId: string; hits: number }
  | { kind: "none"; best: number }
  | { kind: "tied"; best: number; candidates: string[] };

/**
 * 从「每个会话命中几条」里挑一个。并列就是绑不上——不猜。
 * `sessionId` 空串表示这个会话没带过 id（按平台粘的那条）。
 */
export function pickSession(
  ranked: ReadonlyArray<{ sessionId: string; hits: number }>,
  minHits = MIN_FINGERPRINT_HITS,
): SessionPick {
  const top = ranked.reduce((max, item) => Math.max(max, item.hits), 0);
  if (top < minHits) return { kind: "none", best: top };
  const winners = ranked.filter((item) => item.hits === top);
  if (winners.length > 1) {
    return { kind: "tied", best: top, candidates: winners.map((item) => item.sessionId || "(未带 id)") };
  }
  return { kind: "hit", sessionId: winners[0]!.sessionId, hits: top };
}

/**
 * 压缩时发给网页的指令。页面自己就有那段对话，不用把 pi 的序列化历史再塞一遍。
 * 要的是**从头到尾全量**：实测只说「上面这段对话」，网页模型会只写最近几轮。
 * 开头那句「请阅读全文」是实测有效的关键。
 */
export const COMPACTION_PROMPT =
  "请阅读全文，生成一份交接摘要，包含：1.核心目标 2.关键决策及原因 3.已完成事项 4.进行中/待办事项 5.关键代码路径/文件位置。\n" +
  "客观写，给下一个模型接着做。";

/**
 * 切点落在一轮中间时 pi 会再发一个 turn-prefix 请求，它只要「这一轮开头」。
 * 这里也用同一套提示词会让 pi 存两份重复摘要，所以单独一句短的。
 */
export const PREFIX_PROMPT = "上面这些是这次聊天的前一段。写三五行：用户要什么、做到哪了、接着要什么。";

/**
 * pi 压缩后，下一轮请求里会多一条 user 消息（`dist/core/messages.js:7,113`）：
 *
 *   The conversation history before this point was compacted into the following summary:
 *
 *   <summary>
 *   …摘要原文…
 *   </summary>
 *
 * 这条就是我们换会话时要当开场的那段。取不到就返回 null（没有压缩过）。
 */
const SUMMARY_MARKER = "The conversation history before this point was compacted into the following summary:";

export function compactionSummary(messages: ReadonlyArray<{ role: string; content?: unknown }>): string | null {
  for (const message of [...messages].reverse()) {
    if (message.role !== "user") continue;
    const text = textOf(message.content);
    const at = text.indexOf(SUMMARY_MARKER);
    if (at < 0) continue;
    const open = text.indexOf("<summary>", at);
    const close = text.lastIndexOf("</summary>");
    // 截断的摘要：只有开头标签、没有结尾标签 → 从开头标签后面取（不把标签本身当摘要）
    if (open >= 0 && close < open) return text.slice(open + "<summary>".length).trim();
    if (open < 0 || close < open) return text.slice(at + SUMMARY_MARKER.length).trim();
    return text.slice(open + "<summary>".length, close).trim();
  }
  return null;
}

/**
 * 剥离 user 消息里的 pi 压缩摘要标记，只留用户的话。
 * 摘要块（<summary>...</summary>）和前面的标记都不要——
 * 它们是交接上下文，不该当成用户的话发给网页。
 */
export function stripSummaryMarker(text: string): string {
  const at = text.indexOf(SUMMARY_MARKER);
  if (at < 0) return text;
  const close = text.indexOf("</summary>", at);
  if (close < 0) return "";
  return text.slice(close + "</summary>".length).trim();
}

/**
 * 摘要指纹：同一份摘要只当一次开场。
 * pi 的摘要消息会一直留在历史里，所以“有摘要标记”不代表“刚压缩过”。
 */
export function summaryHash(summary: string): string {
  return createHash("sha256").update(summary).digest("hex").slice(0, 16);
}

/**
 * 工具调用参数 → 命令本身。
 * bash 的参数只有一个 `command` 键，历史里发裸命令（不是 JSON 外壳）：
 * 转义符号少、更像人写的、模型读着不隔一层。
 */
export function plainCommandOf(argumentsText: string): string {
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    if (typeof parsed === "string") return parsed;
    if (parsed && typeof parsed === "object" && typeof (parsed as { command?: unknown }).command === "string") {
      return (parsed as { command: string }).command;
    }
  } catch {}
  return argumentsText;
}

/**
 * 工具调用围栏：参数里自带三反引号时把围栏加长，否则会把块提前关掉、历史跟着乱。
 * 和回灌工具结果（`fenceOutput`）一个道理，只是这里带语言标记。
 */
function fenceForCall(name: string, body: string): string {
  const fence = body.includes("```") ? "````" : "```";
  return `${fence}${name}\n${body}\n${fence}`;
}

export interface TranscriptMessage {
  role: string;
  content?: unknown;
  tool_calls?: ReadonlyArray<{ function?: { name?: string; arguments?: string } }>;
}

/**
 * 压缩后开场的对话文本：我（user）/ AI（assistant）的话 + 工具调用命令本身。
 * 标签用「我：」「AI：」——用户定的叫法，不用「用户/助手」。
 * 不要工具结果（role=tool）——实测占最大头（57k 字里 35k，62%），多数是源码
 * dump 和测试输出；要重读模型可以自己再调 bash。system 和摘要标记那条也不要。
 *
 * 对话从摘要那条之后开始取（前面已经被摘要概括）；最后一条「我：」就是当前请求。
 */
export function handoverTranscript(messages: ReadonlyArray<TranscriptMessage>): string {
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role === "user" && textOf(message.content).includes(SUMMARY_MARKER)) {
      start = i + 1;
      break;
    }
  }
  const blocks: string[] = [];
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i]!;
    if (message.role === "system" || message.role === "tool") continue;
    if (message.role === "user") {
      const text = textOf(message.content).trim();
      if (text === "" || isInjected(text)) continue;
      blocks.push(`我：${text}`);
      continue;
    }
    if (message.role !== "assistant") continue;
    const text = textOf(message.content).trim();
    const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const fences: string[] = [];
    for (const call of calls) {
      const name = call?.function?.name;
      if (typeof name !== "string" || name.trim() === "") continue;
      const args = typeof call.function?.arguments === "string"
        ? call.function.arguments
        : JSON.stringify(call.function?.arguments ?? {});
      fences.push(fenceForCall(name, plainCommandOf(args)));
    }
    if (text !== "") {
      blocks.push(fences.length > 0 ? `AI：${text}\n\n${fences.join("\n\n")}` : `AI：${text}`);
    } else if (fences.length > 0) {
      blocks.push(`AI：\n${fences.join("\n\n")}`);
    }
  }
  return blocks.join("\n\n");
}
