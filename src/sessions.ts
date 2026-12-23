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
/**
 * 每个会话留多少条指纹。不能太小：压缩 blob 里装的是**较早**那段对话
 * （最近的 `keepRecentTokens` 不参与摘要），而 pi 每轮都重发全量历史，
 * 指纹按插入顺序截断，cap 太小会把 blob 里那部分正好挤掉。
 */
const PROBE_CAP = 2000;
const KEEP_TURNS = 200;
/** 空条目（建过但一轮都没走）留多久（小时）。老项目 `idle_token_ttl` 默认 1 小时。 */
export const IDLE_TTL_HOURS = 1;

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
  /**
   * 基线：我们开始记之前，页面里就已经有的内容（接手时量一次 / 人工对齐）。
   * 不变量：`context_tokens == seed_tokens + sent_tokens + answer_tokens`。
   */
  seed_tokens: number;
  context_tokens: number;
  /** 上一次页面现量（下限，诊断用；站点会裁剪气泡，所以它可能小于 context_tokens）。 */
  page_tokens?: number;
  sent_tokens: number;
  answer_tokens: number;
  /** true = 起点那部分是从页面补的（账本为空但页面已有历史），不是我们记的。 */
  seeded: boolean;
  /**
   * 这个会话发过的消息指纹（每条开头 40 字原文）。
   * 压缩请求不带 session id，而且整段历史被序列化成一条大消息，只能按子串找回会话。
   */
  probes: string[];
  log: SessionTurn[];
}

export interface SessionsFile {
  sessions: Record<string, SessionEntry>;
  /**
   * 压缩完了、等着换会话的平台 → **压缩时绑定的那个 session id**。
   * 为什么记 id 不记 true：会话身份只有 `x-session-id` 一个东西，压缩后它还是原来那个；
   * 只按平台记的话，标记在、来的却是另一个 id，就会把别人的会话清掉。
   */
  pending_rotation?: Record<string, string>;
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
    seed_tokens: 0,
    context_tokens: 0,
    sent_tokens: 0,
    answer_tokens: 0,
    seeded: false,
    probes: [],
    log: [],
  };
}

function normalizeEntry(platform: string, raw: Partial<SessionEntry> | undefined): SessionEntry {
  const base = emptyEntry(platform);
  if (!raw) return base;
  const merged = {
    ...base,
    ...raw,
    // 键是 session id 之后，条目里的 platform 要保留原值（老账本没有就退回键）
    platform: raw.platform ?? platform,
    setup: { ...base.setup, ...(raw.setup ?? {}) },
    probes: raw.probes ?? [],
    // 老账本里叫 fingerprints（按整条 hash），已经不用了，读进来直接丢掉，别再写回去
    fingerprints: undefined as never,
    log: raw.log ?? [],
  };
  // 老账本没有 seed_tokens：用「上下文 - 已记流水」倒推，保证不变量成立。
  if (raw.seed_tokens === undefined) {
    merged.seed_tokens = Math.max(0, merged.context_tokens - merged.sent_tokens - merged.answer_tokens);
  }
  return merged;
}

/**
 * 惰性清理空条目：只删 turns=0（建过但一轮都没走）且超过 cutoff 的。
 * 有轮数的会话一个不碰——那是真会话（老项目 prune_idle 的红线）。
 */
function pruneIdleEntries(data: SessionsFile, cutoff: number): string[] {
  const dead: string[] = [];
  for (const [key, entry] of Object.entries(data.sessions)) {
    if (entry.turns > 0) continue;
    const used = Date.parse(entry.last_used || entry.created_at);
    if (!Number.isFinite(used) || used >= cutoff) continue;
    delete data.sessions[key];
    dead.push(key);
  }
  return dead;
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
      return { sessions, pending_rotation: parsed.pending_rotation ?? {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { sessions: {}, pending_rotation: {} };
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
      // 惰性清理（老项目 prune_idle 同款）：只删建过但一轮都没走的空条目，有轮数的一律不碰。
      pruneIdleEntries(data, Date.now() - IDLE_TTL_HOURS * 3600_000);
      const entry = emptyEntry(info.platform ?? key, info.cid ?? "", info.url ?? "");
      entry.session_id = info.sessionId ?? "";
      if (info.calls) entry.calls = info.calls;
      data.sessions[key] = entry;
      return entry;
    });
  }

  /**
   * 一次性种子：会话池里没有记录、但页面已经有历史（换进程接手、或用户先手动聊过）。
   * 用页面下限当上下文起点，并且**认定设定已经发过**——页面里已经有对话，
   * 再从头自我介绍一遍、再给一次工具说明，就是用户骂的「每轮都重复设定」。
   */
  async seed(key: string, tokens: number, opts: { setupSent?: boolean } = {}): Promise<void> {
    if (tokens <= 0) return;
    await this.mutate((data) => {
      const entry = normalizeEntry(key, data.sessions[key]);
      if (entry.turns > 0 || entry.context_tokens > 0) return;
      entry.seed_tokens = tokens;
      entry.context_tokens = entry.seed_tokens + entry.sent_tokens + entry.answer_tokens;
      entry.page_tokens = tokens;
      entry.seeded = true;
      if (opts.setupSent !== false) entry.setup = { identity: true, tools: true };
      entry.last_used = now();
      data.sessions[key] = entry;
    });
  }

  /**
   * 对齐基线。`context_tokens` 是**只增不减**的自己累计（发出去的 + 收回来的）；
   * 页面现量只是下限（站点会裁剪气泡），所以默认取两者较大者。
   * `tokens` 传了就按给定值设定（人工校准用）。
   */
  async rebase(key: string, tokens: number, opts: { page?: number } = {}): Promise<SessionEntry> {
    return await this.mutate((data) => {
      const entry = normalizeEntry(key, data.sessions[key]);
      // 基线 = 给定的总数 - 已记流水；基线不可能小于已记流水（那些确实发出去了）。
      entry.seed_tokens = Math.max(0, Math.max(0, tokens) - entry.sent_tokens - entry.answer_tokens);
      entry.context_tokens = entry.seed_tokens + entry.sent_tokens + entry.answer_tokens;
      if (opts.page !== undefined) entry.page_tokens = Math.max(0, opts.page);
      entry.seeded = true;
      entry.last_used = now();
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
      entry.seed_tokens = donor.seed_tokens;
      entry.sent_tokens = donor.sent_tokens;
      entry.answer_tokens = donor.answer_tokens;
      entry.context_tokens = donor.context_tokens;
      entry.seeded = donor.seeded;
      if (donor.page_tokens !== undefined) entry.page_tokens = donor.page_tokens;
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

  /** 把这个会话发过的消息指纹记下来（压缩请求靠它找回会话）。 */
  async addProbes(key: string, probes: string[]): Promise<void> {
    if (probes.length === 0) return;
    await this.mutate((data) => {
      const entry = normalizeEntry(key, data.sessions[key]);
      const merged = new Set(entry.probes);
      for (const probe of probes) merged.add(probe);
      entry.probes = [...merged].slice(-PROBE_CAP);
      data.sessions[key] = entry;
    });
  }

  /**
   * 每个会话在压缩请求那段文本里命中几条指纹（按命中数从多到少）。
   * 判定规则不在这里，见 compaction_guard.pickSession。
   */
  async rankByProbes(blob: string): Promise<Array<{ sessionId: string; hits: number }>> {
    const data = await this.load();
    const ranked = Object.values(data.sessions).map((entry) => ({
      sessionId: entry.session_id,
      hits: entry.probes.filter((probe) => blob.includes(probe)).length,
    }));
    return ranked.filter((item) => item.hits > 0).sort((a, b) => b.hits - a.hits);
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
      countTurn?: boolean;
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
      if (input.countTurn !== false) entry.turns += 1;
      entry.sent_tokens += sentTokens;
      entry.answer_tokens += answerTokens;
      entry.context_tokens = entry.seed_tokens + entry.sent_tokens + entry.answer_tokens;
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
  /** 惰性清理的空条目（建过但一轮都没走、且超过 TTL）。有轮数的一个不删。 */
  async pruneIdle(ttlHours: number = IDLE_TTL_HOURS): Promise<string[]> {
    if (!(ttlHours > 0)) return [];
    const cutoff = Date.now() - ttlHours * 3600_000;
    return await this.mutate((data) => pruneIdleEntries(data, cutoff));
  }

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

  /** 压缩完了：记下压缩时绑定的 session id，下一次**同一个 id** 的正常请求才换会话。 */
  async markRotation(platform: string, sessionId = ""): Promise<void> {
    await this.mutate((data) => {
      data.pending_rotation = { ...(data.pending_rotation ?? {}), [platform]: sessionId };
    });
  }

  async hasRotation(platform: string, sessionId = ""): Promise<boolean> {
    const pending = (await this.load()).pending_rotation?.[platform];
    // 没标记、或者标记是给别的 session id 的，都不许换会话。
    return pending !== undefined && pending === sessionId;
  }

  async clearRotation(platform: string): Promise<void> {
    await this.mutate((data) => {
      if (data.pending_rotation) delete data.pending_rotation[platform];
    });
  }
}
