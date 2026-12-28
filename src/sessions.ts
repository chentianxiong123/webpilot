/**
 * 会话池：一个平台 = 一个 tab = 一个网页会话，全生命周期由我们自己记。
 *
 * 结构参考老项目 `AIweb2mcp/core/sessions.py:SessionPool`，但**键不一样**：
 * 老项目按 consumer(token) 认人——那个年代 MCP 调用不带会话 id，只能这样。
 * 现在客户端带 `x-session-id`，键就是 `平台#会话id`，一个真会话一条账，不用猜。
 * 条目里还多存两样老项目没有的东西：
 *
 * 1. `setup`：这一页对话里「自我介绍 / 工具说明」发过没有。
 *    以前是靠扫页面文字判断的——站点会把旧气泡卸载掉，扫不到就当成新会话，
 *    于是每问两句就重新发一遍工具说明。**这个状态必须自己记。**
 * 2. 逐轮流水：我们发进去的 + 它答出来的，累加成 `context_tokens`，
 *    就是下一轮网页模型要重读的上下文（缓存前缀）。**纯理论累计，不量页面 DOM**。
 *
 * 落盘 `state_dir/sessions.json`：
 *
 * ```json
 * { "sessions": {
 *     "newapi/agnes": {
 *       "platform": "newapi/agnes", "cid": "", "url": "...", "title": "什么是 CDN",
 *       "calls": 3, "created_at": "...", "last_used": "...",
 *       "setup": { "identity": true, "tools": true },
 *       "turns": 3, "context_tokens": 41235, "sent_tokens": 15745, "answer_tokens": 25490,
 *       "log": [ ... ] } } }
 * ```
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FileMutex, atomicWriteFile } from "./file_lock.ts";
import { estimateTokens } from "./usage.ts";

/** 流水保留最近多少轮（只影响文件大小，不影响累计值）。 */
const KEEP_TURNS = 200;

export interface SessionSetup {
  identity: boolean;
  tools: boolean;
}

export interface SessionTurn {
  at: string;
  cid: string;
  sent_chars: number;
  sent_tokens: number;
  answer_chars: number;
  answer_tokens: number;
}

export interface SessionEntry {
  platform: string;
  /** 客户端给的会话 id（pi 的 x-session-id）；粘性就靠它。空 = 没带，退回按平台粘。 */
  session_id: string;
  cid: string;
  url: string;
  title: string;
  calls: number;
  created_at: string;
  last_used: string;
  setup: SessionSetup;
  turns: number;
  /** 理论累计上下文 = sent_tokens + answer_tokens（缓存前缀，不量页面）。 */
  context_tokens: number;
  sent_tokens: number;
  answer_tokens: number;
  log: SessionTurn[];
}

export interface SessionsFile {
  sessions: Record<string, SessionEntry>;
}

function now(): string {
  return new Date().toISOString();
}

function emptyEntry(platform: string, cid = "", url = ""): SessionEntry {
  return {
    platform,
    session_id: "",
    cid,
    url,
    title: "",
    calls: 0,
    created_at: now(),
    last_used: now(),
    setup: { identity: false, tools: false },
    turns: 0,
    context_tokens: 0,
    sent_tokens: 0,
    answer_tokens: 0,
    log: [],
  };
}

function normalizeEntry(platform: string, raw: Partial<SessionEntry> | undefined): SessionEntry {
  // platform 参数可能是 `平台#会话id` 整串键，平台名只取前半段
  const platformName = platform.split("#")[0] ?? platform;
  const base = emptyEntry(platformName);
  if (!raw) return base;
  const merged = {
    ...base,
    ...raw,
    // 键是 `平台#会话id` 之后，条目里的 platform 要保留原值；
    // 老账本没这个字段时退回键的前半段（整串键不能当平台名，不然 clearPlatform 漏掉它）
    platform: raw.platform ?? platform.split("#")[0] ?? platform,
    setup: { ...base.setup, ...(raw.setup ?? {}) },
    log: raw.log ?? [],
  };
  // 理论累计：context_tokens 恒等于 sent + answer（老账本也按这个口径校正）。
  merged.context_tokens = merged.sent_tokens + merged.answer_tokens;
  return merged;
}

/**
 * 会话键：客户端给的 session id 优先（pi 的 `x-session-id`，粘性靠它），
 * 没带才退回按平台粘——那时候就只剩「一个平台一个会话」。
 */
export function sessionKey(platform: string, sessionId?: string | null): string {
  const id = (sessionId ?? "").trim();
  return id ? `${platform}#${id}` : platform;
}

export class SessionPool {
  private readonly file: string;
  private readonly fileLock: FileMutex;

  constructor(stateDir: string) {
    this.file = join(stateDir, "sessions.json");
    this.fileLock = new FileMutex(`${this.file}.lock`);
  }

  private async load(): Promise<SessionsFile> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<SessionsFile>;
      const sessions: Record<string, SessionEntry> = {};
      for (const [key, entry] of Object.entries(parsed.sessions ?? {})) sessions[key] = normalizeEntry(key, entry);
      return { sessions };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { sessions: {} };
    }
  }

  private async mutate<T>(fn: (data: SessionsFile) => T): Promise<T> {
    return await this.fileLock.run(async () => {
      const data = await this.load();
      const out = fn(data);
      await atomicWriteFile(this.file, JSON.stringify(data, null, 2));
      return out;
    });
  }

  async get(key: string): Promise<SessionEntry | null> {
    return (await this.load()).sessions[key] ?? null;
  }

  async list(): Promise<SessionEntry[]> {
    const data = await this.load();
    return Object.values(data.sessions).sort((a, b) => b.last_used.localeCompare(a.last_used));
  }

  /**
   * 开一个新会话：页面被清空、换了会话（cid 变了）、或第一次接手时调用。
   * 一切归零——设定要重发、上下文从头记。
   */
  async begin(
    key: string,
    info: { cid?: string; url?: string; calls?: number; platform?: string; sessionId?: string } = {},
  ): Promise<SessionEntry> {
    return await this.mutate((data) => {
      const entry = emptyEntry(info.platform ?? key, info.cid ?? "", info.url ?? "");
      entry.session_id = info.sessionId ?? "";
      if (info.calls) entry.calls = info.calls;
      data.sessions[key] = entry;
      return entry;
    });
  }

  /**
   * 接手同一个页面上的另一份会话账。
   *
   * 客户端换了 session id（新开一个 pi 会话、或干脆没带），但**页面还是那一页**：
   * 对话内容、设定、流水都还在。这时候新账本要从旧账本接手，
   * 而不是当成 0 轮新会话——否则又会在聊到一半时重发自我介绍和工具说明。
   */
  async adopt(key: string, donor: SessionEntry): Promise<SessionEntry> {
    return await this.mutate((data) => {
      const entry = normalizeEntry(key, data.sessions[key]);
      entry.platform = donor.platform || entry.platform;
      entry.cid = donor.cid;
      entry.url = donor.url || entry.url;
      entry.title = entry.title || donor.title;
      entry.setup = { ...donor.setup };
      entry.turns = donor.turns;
      entry.sent_tokens = donor.sent_tokens;
      entry.answer_tokens = donor.answer_tokens;
      entry.context_tokens = donor.context_tokens;
      entry.log = [...donor.log];
      entry.last_used = now();
      data.sessions[key] = entry;
      return entry;
    });
  }

  /** 记「这一页对话里发过哪些设定」。发出去就记，失败也不回滚（页面里已经有了）。 */
  async markSetup(key: string, patch: Partial<SessionSetup>): Promise<SessionEntry> {
    return await this.mutate((data) => {
      const entry = normalizeEntry(key, data.sessions[key]);
      entry.setup = { ...entry.setup, ...patch };
      entry.last_used = now();
      data.sessions[key] = entry;
      return entry;
    });
  }

  /** 记一轮：发进去的文本 + 收回来的回答，都算进上下文。 */
  async recordTurn(
    key: string,
    input: {
      cid: string;
      url: string;
      sent: string;
      answer: string;
      /** 思考区原文：并入输出 token（老项目口径，思考区是输出的一部分，不单列字段）。 */
      thinking?: string;
      title?: string;
      platform?: string;
      sessionId?: string;
      /** 压缩轮只烧页面额度，不算对话轮数（轮数是设定决策的唯一依据）。 */
    },
  ): Promise<SessionEntry> {
    // 老项目口径：全部自己累计，不读站点后台、不查它的日志。
    const sentTokens = estimateTokens(input.sent);
    const thinking = input.thinking ?? "";
    const answerTokens = estimateTokens(input.answer) + estimateTokens(thinking);
    return await this.mutate((data) => {
      const entry = normalizeEntry(key, data.sessions[key]);
      if (input.platform) entry.platform = input.platform;
      if (input.sessionId !== undefined) entry.session_id = input.sessionId;
      entry.cid = input.cid;
      entry.url = input.url || entry.url;
      if (input.title && !entry.title) entry.title = input.title.slice(0, 60);
      entry.calls += 1;
      entry.turns += 1;
      entry.sent_tokens += sentTokens;
      entry.answer_tokens += answerTokens;
      entry.context_tokens = entry.sent_tokens + entry.answer_tokens;
      entry.last_used = now();
      entry.log.push({
        at: entry.last_used,
        cid: input.cid,
        sent_chars: input.sent.length,
        sent_tokens: sentTokens,
        answer_chars: input.answer.length + thinking.length,
        answer_tokens: answerTokens,
      });
      if (entry.log.length > KEEP_TURNS) entry.log = entry.log.slice(-KEEP_TURNS);
      data.sessions[key] = entry;
      return entry;
    });
  }

  /** 页面上的对话没了：这个平台的所有会话账一起作废（否则旧的高轮数账会挡住重新发设定）。 */
  async clearPlatform(platform: string): Promise<void> {
    await this.mutate((data) => {
      for (const [key, entry] of Object.entries(data.sessions)) {
        if (entry.platform === platform || key === platform) delete data.sessions[key];
      }
    });
  }

  async clear(key: string): Promise<void> {
    await this.mutate((data) => {
      delete data.sessions[key];
    });
  }
}
