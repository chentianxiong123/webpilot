/**
 * 会话池：一个平台 = 一个 tab = 一个网页会话，全生命周期由我们自己记。
 *
 * 这套结构照搬老项目 `AIweb2mcp/core/sessions.py:SessionPool`（键从 consumer 换成 platform，
 * 因为 webpilot 一个平台只挂一个 tab），并在条目里多存两样老项目没有的东西：
 *
 * 1. `setup`：这一页对话里「自我介绍 / 工具说明」发过没有。
 *    以前是靠扫页面文字判断的——站点会把旧气泡卸载掉，扫不到就当成新会话，
 *    于是每问两句就重新发一遍工具说明。**这个状态必须自己记。**
 * 2. 逐轮流水：我们发进去的 + 它答出来的，累加成 `context_tokens`，
 *    就是下一轮网页模型要重读的上下文（缓存前缀）。同样不看页面。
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
 *       "seeded": false, "log": [ ... ] } } }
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
  cid: string;
  url: string;
  title: string;
  calls: number;
  created_at: string;
  last_used: string;
  setup: SessionSetup;
  turns: number;
  context_tokens: number;
  sent_tokens: number;
  answer_tokens: number;
  /** true = 起点那部分是从页面补的（账本为空但页面已有历史），不是我们记的。 */
  seeded: boolean;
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
    seeded: false,
    log: [],
  };
}

function normalizeEntry(platform: string, raw: Partial<SessionEntry> | undefined): SessionEntry {
  const base = emptyEntry(platform);
  if (!raw) return base;
  return {
    ...base,
    ...raw,
    platform,
    setup: { ...base.setup, ...(raw.setup ?? {}) },
    log: raw.log ?? [],
  };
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

  async get(platform: string): Promise<SessionEntry | null> {
    return (await this.load()).sessions[platform] ?? null;
  }

  async list(): Promise<SessionEntry[]> {
    const data = await this.load();
    return Object.values(data.sessions).sort((a, b) => b.last_used.localeCompare(a.last_used));
  }

  /**
   * 开一个新会话：页面被清空、换了会话（cid 变了）、或第一次接手时调用。
   * 一切归零——设定要重发、上下文从头记。
   */
  async begin(platform: string, info: { cid?: string; url?: string; calls?: number } = {}): Promise<SessionEntry> {
    return await this.mutate((data) => {
      const entry = emptyEntry(platform, info.cid ?? "", info.url ?? "");
      if (info.calls) entry.calls = info.calls;
      data.sessions[platform] = entry;
      return entry;
    });
  }

  /**
   * 一次性种子：会话池里没有记录、但页面已经有历史（换进程接手、或用户先手动聊过）。
   * 用页面下限当上下文起点，并且**认定设定已经发过**——页面里已经有对话，
   * 再从头自我介绍一遍、再给一次工具说明，就是用户骂的「每轮都重复设定」。
   */
  async seed(platform: string, tokens: number, opts: { setupSent?: boolean } = {}): Promise<void> {
    if (tokens <= 0) return;
    await this.mutate((data) => {
      const entry = normalizeEntry(platform, data.sessions[platform]);
      if (entry.turns > 0 || entry.context_tokens > 0) return;
      entry.context_tokens = tokens;
      entry.seeded = true;
      if (opts.setupSent !== false) entry.setup = { identity: true, tools: true };
      entry.last_used = now();
      data.sessions[platform] = entry;
    });
  }

  /** 记「这一页对话里发过哪些设定」。发出去就记，失败也不回滚（页面里已经有了）。 */
  async markSetup(platform: string, patch: Partial<SessionSetup>): Promise<SessionEntry> {
    return await this.mutate((data) => {
      const entry = normalizeEntry(platform, data.sessions[platform]);
      entry.setup = { ...entry.setup, ...patch };
      entry.last_used = now();
      data.sessions[platform] = entry;
      return entry;
    });
  }

  /** 记一轮：发进去的文本 + 收回来的回答，都算进上下文。 */
  async recordTurn(
    platform: string,
    input: { cid: string; url: string; sent: string; answer: string; title?: string },
  ): Promise<SessionEntry> {
    const sentTokens = estimateTokens(input.sent);
    const answerTokens = estimateTokens(input.answer);
    return await this.mutate((data) => {
      const entry = normalizeEntry(platform, data.sessions[platform]);
      entry.cid = input.cid;
      entry.url = input.url || entry.url;
      if (input.title && !entry.title) entry.title = input.title.slice(0, 60);
      entry.calls += 1;
      entry.turns += 1;
      entry.sent_tokens += sentTokens;
      entry.answer_tokens += answerTokens;
      entry.context_tokens += sentTokens + answerTokens;
      entry.last_used = now();
      entry.log.push({
        at: entry.last_used,
        cid: input.cid,
        sent_chars: input.sent.length,
        sent_tokens: sentTokens,
        answer_chars: input.answer.length,
        answer_tokens: answerTokens,
      });
      if (entry.log.length > KEEP_TURNS) entry.log = entry.log.slice(-KEEP_TURNS);
      data.sessions[platform] = entry;
      return entry;
    });
  }

  async clear(platform: string): Promise<void> {
    await this.mutate((data) => {
      delete data.sessions[platform];
    });
  }
}
