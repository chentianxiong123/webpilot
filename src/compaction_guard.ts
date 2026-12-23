import { createHash } from "node:crypto";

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
const PREFIX_HINT = /NEW conversation messages to incorporate/;
const HISTORY_HINT = /conversation to summarize/;
const UPDATE_HINT = /earlier context from an ongoing conversation/;

/** content 可能是字符串，也可能是 parts 数组（pi 的图片/文本混排）。 */
function textOf(content: unknown): string {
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
  if (!textOf(first.content).includes(SUMMARIZER)) return null;
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  if (!lastUser) return null;
  const body = textOf(lastUser.content);
  if (PREFIX_HINT.test(body)) return "prefix";
  if (HISTORY_HINT.test(body)) return "history";
  if (UPDATE_HINT.test(body)) return "update";
  return null;
}

/** pi 摘要序列化时把 tool 结果截断到 2000 字，所以只拿前缀算，整条对不上。 */
const TOOL_HASH_CHARS = 512;

export function messageHash(role: string, content: unknown): string {
  const raw = textOf(content);
  const text = role === "tool" ? raw.slice(0, TOOL_HASH_CHARS) : raw;
  return createHash("md5").update(`${role}\u0000${text}`).digest("hex");
}

/**
 * 这一轮请求的指纹：用来在压缩请求没有 session id 时，认出它属于哪个会话。
 * **跳过 system**：那是 pi 的固定提示词，每个会话都一样，算进去会命中所有人。
 */
export function requestFingerprints(messages: ReadonlyArray<{ role: string; content?: unknown }>): string[] {
  const out = new Set<string>();
  for (const message of messages) {
    if (message.role === "system") continue;
    out.add(messageHash(message.role, message.content));
  }
  return [...out];
}

/** 绑定判定的下限：至少两条对得上才认，一条短消息（"收到"）在多个会话里都可能出现。 */
export const MIN_FINGERPRINT_HITS = 2;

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

/** 压缩时发给网页的指令。页面自己就有那段对话，不用把 pi 的序列化历史再塞一遍。 */
export const COMPACTION_PROMPT = "把上面这段对话压成一段摘要。保留正在做的事、改过的文件、还没做完的事。用中文，直接写摘要，不要客套。";
