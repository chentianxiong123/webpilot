/**
 * 对话流水账：这一页对话到底被塞进去多少、被答出来多少，由我们自己记。
 *
 * 为什么不信 DOM：站点会卸载旧气泡、折叠代码块、不渲染思考区、注入它自己的系统提示——
 * DOM 是残的，量出来只能是下限。而**计费口径必须在自己手里**：我们发进去的每一段文本、
 * 收回来的每一条回答，全是我们自己产生的，逐轮累加就是网页模型每一轮真正重读的上下文。
 *
 * 一个平台同时只挂一个会话（同平台严禁并发），所以按平台记一份：
 *
 * ```
 * context_tokens = Σ(发进去的 sent_tokens) + Σ(收回来的 answer_tokens)
 * ```
 *
 * 第 n 轮：
 * - `cached_tokens`（缓存前缀）= 这一轮开始前的 `context_tokens`
 * - `fresh_tokens`           = 这一轮发进去的文本
 * - `prompt_tokens`          = cached + fresh（模型这一轮读的全部输入）
 *
 * 会话被清空（页面一条消息都没有）或换了会话（cid 变了）→ 归零重记。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FileMutex, atomicWriteFile } from "./file_lock.ts";
import { estimateTokens } from "./usage.ts";

/** 流水保留最近多少轮（只影响文件大小，不影响累计值）。 */
const KEEP_TURNS = 200;

export interface TranscriptTurn {
  at: string;
  cid: string;
  sent_chars: number;
  sent_tokens: number;
  answer_chars: number;
  answer_tokens: number;
}

export interface TranscriptFile {
  platform: string;
  cid: string;
  turns: number;
  context_tokens: number;
  sent_tokens: number;
  answer_tokens: number;
  updated_at: string;
  /** true = 起点那部分是从页面补的（流水账为空但页面已有历史），不是我们记的。 */
  seeded: boolean;
  log: TranscriptTurn[];
}

function emptyTranscript(platform: string): TranscriptFile {
  return {
    platform,
    cid: "",
    turns: 0,
    context_tokens: 0,
    sent_tokens: 0,
    answer_tokens: 0,
    updated_at: new Date().toISOString(),
    seeded: false,
    log: [],
  };
}

export class TranscriptStore {
  private readonly file: string;
  private readonly fileLock: FileMutex;
  readonly platform: string;

  constructor(stateDir: string, platform: string) {
    if (!platform) throw new Error("platform 不能为空");
    this.platform = platform;
    this.file = join(stateDir, "transcripts", `${platform.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
    this.fileLock = new FileMutex(`${this.file}.lock`);
  }

  async load(): Promise<TranscriptFile> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<TranscriptFile>;
      return { ...emptyTranscript(this.platform), ...parsed, log: parsed.log ?? [] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyTranscript(this.platform);
      throw error;
    }
  }

  /** 这一轮开始前的上下文（= 这一轮的缓存前缀）。 */
  async contextTokens(): Promise<number> {
    return (await this.load()).context_tokens;
  }

  /** 会话被清空/换了会话：累计归零，重新记。 */
  async reset(cid = ""): Promise<void> {
    await this.fileLock.run(() => atomicWriteFile(this.file, JSON.stringify({ ...emptyTranscript(this.platform), cid }, null, 2)));
  }

  /**
   * 一次性种子：流水账还是空的，但页面上已经有历史（用户先手动聊过、或换了个进程接手）。
   * 这时用页面量出来的下限当起点，之后一律自己累计。`seeded` 留痕可审计。
   */
  async seed(cid: string, tokens: number): Promise<void> {
    if (tokens <= 0) return;
    await this.fileLock.run(async () => {
      const data = await this.load();
      if (data.turns > 0 || data.context_tokens > 0) return;
      data.cid = cid;
      data.context_tokens = tokens;
      data.seeded = true;
      data.updated_at = new Date().toISOString();
      await atomicWriteFile(this.file, JSON.stringify(data, null, 2));
    });
  }

  /** 记一轮：发进去的文本 + 收回来的回答，都算进上下文。 */
  async recordTurn(input: { cid: string; sent: string; answer: string }): Promise<TranscriptFile> {
    const sentTokens = estimateTokens(input.sent);
    const answerTokens = estimateTokens(input.answer);
    return await this.fileLock.run(async () => {
      const data = await this.load();
      data.cid = input.cid;
      data.turns += 1;
      data.sent_tokens += sentTokens;
      data.answer_tokens += answerTokens;
      data.context_tokens += sentTokens + answerTokens;
      data.updated_at = new Date().toISOString();
      data.log.push({
        at: data.updated_at,
        cid: input.cid,
        sent_chars: input.sent.length,
        sent_tokens: sentTokens,
        answer_chars: input.answer.length,
        answer_tokens: answerTokens,
      });
      if (data.log.length > KEEP_TURNS) data.log = data.log.slice(-KEEP_TURNS);
      await atomicWriteFile(this.file, JSON.stringify(data, null, 2));
      return data;
    });
  }
}
