/**
 * Token 估算与账本。
 *
 * 网页版上游不回传 usage，只能按字符估。口径直接沿用 AIweb2mcp 的定版
 * （`docs/token-accounting.md`）：汉字 1 字 = 1 token、其余 2 字 = 1 token，
 * 宁可多算不可漏算；只算正文，不算缓存、不算检索注入。
 */
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { FileMutex, atomicWriteFile } from "./file_lock.ts";

const CN_CHARS_PER_TOKEN = 1.0; // 汉字：1 字 = 1 token
const EN_CHARS_PER_TOKEN = 2.0; // 英文/标点/数字/空格：2 字 = 1 token

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  /** 其中属于「网页里早就在的上下文」的部分：网页模型每轮都要重读，按缓存算。 */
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
 * 网页模型每轮都要把整段对话重读一遍，所以 prompt 应该是「缓存前缀 + 这轮新发的」，
 * 只数新发的会少算几百倍（真机实测：网页对话已经 12k token，而单条新消息只有十几 token）。
 */
export function estimateUsage(prompt: string, completion: string, cachedTokens = 0): Usage {
  const fresh = estimateTokens(prompt);
  const promptTokens = cachedTokens + fresh;
  const completionTokens = estimateTokens(completion);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...(cachedTokens > 0 ? { cached_tokens: cachedTokens } : {}),
  };
}

export interface UsageTotals {
  message_count: number;
  /** 计费的输入（含缓存前缀重读）。 */
  tokens_in: number;
  tokens_out: number;
  /** tokens_in 里属于缓存前缀的部分（老账本没有这个字段，读的时候补 0）。 */
  tokens_cached: number;
}

export interface UsageLedgerFile extends UsageTotals {
  by_platform: Record<string, UsageTotals>;
}

function emptyTotals(): UsageTotals {
  return { message_count: 0, tokens_in: 0, tokens_out: 0, tokens_cached: 0 };
}

function emptyFile(): UsageLedgerFile {
  return { ...emptyTotals(), by_platform: {} };
}

/**
 * 累计账本 `state_dir/usage.json`：总账 + 按平台分项（字段与老项目一致）。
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
      const fixed = (totals: Partial<UsageTotals> | undefined): UsageTotals => ({ ...emptyTotals(), ...totals });
      const byPlatform: Record<string, UsageTotals> = {};
      for (const [key, totals] of Object.entries(parsed.by_platform ?? {})) byPlatform[key] = fixed(totals);
      return { ...emptyTotals(), ...parsed, tokens_cached: parsed.tokens_cached ?? 0, by_platform: byPlatform };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyFile();
      throw error;
    }
  }

  /** 一轮问答 = 一条 prompt + 一条回答，message_count 加 2。 */
  async record(platform: string, usage: Usage): Promise<void> {
    try {
      await this.fileLock.run(async () => {
        const data = await this.load();
        data.message_count += 2;
        data.tokens_in += usage.prompt_tokens;
        data.tokens_out += usage.completion_tokens;
        data.tokens_cached += usage.cached_tokens ?? 0;
        const per = data.by_platform[platform] ?? emptyTotals();
        per.message_count += 2;
        per.tokens_in += usage.prompt_tokens;
        per.tokens_out += usage.completion_tokens;
        per.tokens_cached += usage.cached_tokens ?? 0;
        data.by_platform[platform] = per;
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
