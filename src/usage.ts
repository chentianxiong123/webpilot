/**
 * Token 估算与账本。
 *
 * 网页版上游不回传 usage，只能按字符估。字符口径直接沿用 AIweb2mcp 的定版
 * （`docs/token-accounting.md`）：汉字 1 字 = 1 token、其余 2 字 = 1 token，宁可多算不可漏算。
 *
 * 缓存前缀（cached_tokens）**永远是理论累计**：会话池里自己记的 `context_tokens`，
 * 不量页面 DOM（站点会裁气泡/虚拟化，量出来只是下限）。
 *
 * 三个字段的拆法也沿用老项目 `proxy/session.py:track_message`（commit 207bb68）：
 *
 * | 老项目            | 这里            | 含义 |
 * |-------------------|-----------------|------|
 * | `new_input_tokens`| `tokens_fresh`  | 这一轮新发进去的文本 |
 * | `cached_tokens`   | `tokens_cached` | 之前就在网页里的上下文（模型每轮重读的部分） |
 * | `output_tokens`   | `tokens_out`    | 这一轮回答（含工具块） |
 * | 三者之和          | `tokens_in`     | 计费的输入 = 缓存前缀 + 新鲜输入 |
 *
 * 与老项目的唯一区别：老项目靠「上一轮累计的输入+输出」推算前缀；这里**现量页面**——
 * 网页对话长度就是精确前缀，页面被清空时自动归零，不用维护累加状态。
 * （老项目后来删掉 cached_tokens，理由是「网页版抓不到命中量」；这个理由在这儿不成立。）
 */
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { FileMutex, atomicWriteFile } from "./file_lock.ts";

// 高估口径（对齐老项目 AIweb2mcp 的定版）：宁可多算不可漏算。
const CN_CHARS_PER_TOKEN = 1.0; // 汉字：1 字 = 1 token
const EN_CHARS_PER_TOKEN = 2.0; // 英文/标点/数字/空格：2 字 = 1 token

export interface Usage {
  /** 计费的输入 = cached_tokens + fresh_tokens。 */
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** 这一轮新发进去的文本（老项目的 new_input_tokens）。缺省按 prompt - cached 推。 */
  fresh_tokens?: number;
  /** 发送之前网页里已经存在的上下文（老项目的 cached_tokens）。缺省 0。 */
  cached_tokens?: number;
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cn = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)) cn += 1;
  }
  const other = text.length - cn;
  return Math.max(1, Math.trunc(cn / CN_CHARS_PER_TOKEN + other / EN_CHARS_PER_TOKEN));
}

/**
 * prompt 是这一轮真正发给网页的全部文本，completion 是网页回答原文（含工具块）。
 *
 * `cachedTokens` 是发送之前网页里已经存在的上下文长度（= 缓存前缀）。
 * 网页模型每轮都要把整段对话重读一遍，所以计费输入 = 前缀 + 这轮新发的；
 * 只数新发的会少算几百倍（真机实测：网页对话 12,376 token，而单条新消息只有十几 token）。
 */
export function estimateUsage(prompt: string, completion: string, cachedTokens = 0): Usage {
  const fresh = estimateTokens(prompt);
  const promptTokens = cachedTokens + fresh;
  const completionTokens = estimateTokens(completion);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    fresh_tokens: fresh,
    cached_tokens: cachedTokens,
  };
}

export interface UsageTotals {
  message_count: number;
  /** 计费的输入（= tokens_cached + tokens_fresh），跟老项目 `tokens_in` 一致。 */
  tokens_in: number;
  /** 缓存前缀重读的部分。 */
  tokens_cached: number;
  /** 新鲜输入（老项目的 new_input_tokens）。 */
  tokens_fresh: number;
  tokens_out: number;
}

/** 账本格式版本（照老项目归档：字段只增不改语义，改口径要升版本号）。 */
export const USAGE_SCHEMA_VERSION = 1;

export interface UsageLedgerFile extends UsageTotals {
  schema_version: number;
  by_platform: Record<string, UsageTotals>;
  /** 按会话（cid）分项，对应老项目的 sessions.json 里的每会话用量。 */
  by_conversation: Record<string, UsageTotals>;
}

function emptyTotals(): UsageTotals {
  return { message_count: 0, tokens_in: 0, tokens_cached: 0, tokens_fresh: 0, tokens_out: 0 };
}

function emptyFile(): UsageLedgerFile {
  return { schema_version: USAGE_SCHEMA_VERSION, ...emptyTotals(), by_platform: {}, by_conversation: {} };
}

/** 老账本缺字段（尤其 tokens_cached / tokens_fresh）时补 0，别让读账本的人崩。 */
function normalizeTotals(raw: Partial<UsageTotals> | undefined): UsageTotals {
  const totals = { ...emptyTotals(), ...raw };
  if (raw?.tokens_cached === undefined && raw?.tokens_fresh !== undefined) {
    totals.tokens_cached = Math.max(0, totals.tokens_in - totals.tokens_fresh);
  }
  if (raw?.tokens_fresh === undefined) {
    totals.tokens_fresh = Math.max(0, totals.tokens_in - totals.tokens_cached);
  }
  return totals;
}

/**
 * 累计账本 `state_dir/usage.json`：总账 + 按平台 + 按会话。
 * 写失败不抛——统计不该毁掉已经拿到的回答，只记 errors.jsonl。
 */
export class UsageLedger {
  private readonly file: string;
  private readonly errorFile: string;
  private readonly fileLock: FileMutex;

  constructor(stateDir: string) {
    this.file = join(stateDir, "usage.json");
    this.errorFile = join(stateDir, "errors.jsonl");
    this.fileLock = new FileMutex(`${this.file}.lock`);
  }

  private async load(): Promise<UsageLedgerFile> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<UsageLedgerFile>;
      const { schema_version: version, by_platform, by_conversation, ...totals } = parsed;
      const byPlatform: Record<string, UsageTotals> = {};
      for (const [key, value] of Object.entries(by_platform ?? {})) byPlatform[key] = normalizeTotals(value);
      const byConversation: Record<string, UsageTotals> = {};
      for (const [key, value] of Object.entries(by_conversation ?? {})) byConversation[key] = normalizeTotals(value);
      // 老账本没有版本号：认成 1（字段口径没变过），下次落盘就带上。
      return {
        schema_version: version ?? USAGE_SCHEMA_VERSION,
        ...normalizeTotals(totals),
        by_platform: byPlatform,
        by_conversation: byConversation,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
      throw error;
    }
  }

  /** 一轮问答 = 一条 prompt + 一条回答，message_count 加 2。 */
  async record(platform: string, usage: Usage, conversationId = ""): Promise<void> {
    try {
      await this.fileLock.run(async () => {
        const data = await this.load();
        const cached = usage.cached_tokens ?? 0;
        const fresh = usage.fresh_tokens ?? Math.max(0, usage.prompt_tokens - cached);
        const add = (totals: UsageTotals): UsageTotals => {
          totals.message_count += 2;
          totals.tokens_in += usage.prompt_tokens;
          totals.tokens_cached += cached;
          totals.tokens_fresh += fresh;
          totals.tokens_out += usage.completion_tokens;
          return totals;
        };
        add(data);
        data.by_platform[platform] = add(data.by_platform[platform] ?? emptyTotals());
        if (conversationId) data.by_conversation[conversationId] = add(data.by_conversation[conversationId] ?? emptyTotals());
        await atomicWriteFile(this.file, JSON.stringify(data, null, 2));
      });
    } catch (error) {
      const line = JSON.stringify({ at: new Date().toISOString(), platform, error: (error as Error).message });
      await appendFile(this.errorFile, `${line}\n`, "utf8").catch(() => undefined);
    }
  }

  async read(): Promise<UsageLedgerFile> {
    return await this.fileLock.run(async () => await this.load());
  }
}
