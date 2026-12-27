/**
 * 每日轮次上限（防跑飞）+ 提问前随机间隔。状态落盘，进程重启继续生效。
 *
 * **没有冷却**：失败了就失败，报错交给客户端；不自动停摆。用户明确要求废掉。
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { RateLimitError } from "./errors.ts";
import { FileMutex, atomicWriteFile } from "./file_lock.ts";
import { KeyedMutex } from "./locks.ts";

interface LimitsFile {
  date: string;
  daily: Record<string, number>;
}

function today(now: () => number): string {
  return new Date(now()).toISOString().slice(0, 10);
}

export interface RateLimitSettings {
  max_rounds_per_day: number;
  /** 提问前随机间隔（老项目 min_interval / max_interval，秒）：默认 0 = 不等 */
  ask_interval_min_ms?: number;
  ask_interval_max_ms?: number;
}

// 默认按「一天 1000 轮」兜底：这是防跑飞的护栏，不是业务限额（40 轮一天连自测都不够）。
export const RATE_LIMIT_DEFAULTS: RateLimitSettings = { max_rounds_per_day: 1000 };

export class PlatformRateLimiter {
  private readonly file: string;
  private readonly now: () => number;
  private readonly mutex = new KeyedMutex();
  private readonly fileLock: FileMutex;

  constructor(stateDir: string, now: () => number = () => Date.now()) {
    this.file = join(stateDir, "limits.json");
    this.fileLock = new FileMutex(`${this.file}.lock`);
    this.now = now;
  }

  private readonly lastAsk = new Map<string, number>();

  /**
   * 提问前的随机间隔，照老项目 `_rate_limit_async`：同平台两次提问之间随机等一段。
   * 由调用方在平台锁里调，所以天然串行；默认 0 = 不等。
   */
  async waitAskInterval(platform: string, settings: Partial<RateLimitSettings> = {}): Promise<number> {
    const lo = Math.max(0, Math.min(settings.ask_interval_min_ms ?? 0, settings.ask_interval_max_ms ?? 0));
    const hi = Math.max(0, Math.max(settings.ask_interval_min_ms ?? 0, settings.ask_interval_max_ms ?? 0));
    if (hi === 0) return 0;
    const target = lo + Math.random() * (hi - lo);
    const since = this.now() - (this.lastAsk.get(platform) ?? 0);
    const wait = Math.max(0, target - since);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastAsk.set(platform, this.now());
    return Math.round(wait);
  }

  private async withFile<T>(fn: () => Promise<T>): Promise<T> {
    return await this.mutex.run("limits", () => this.fileLock.run(fn));
  }

  private async load(): Promise<LimitsFile> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<LimitsFile>;
      const date = today(this.now);
      if (parsed.date !== date) return { date, daily: {} };
      return { date, daily: parsed.daily ?? {} };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { date: today(this.now), daily: {} };
      }
      throw error;
    }
  }

  private async save(data: LimitsFile): Promise<void> {
    await atomicWriteFile(this.file, JSON.stringify(data, null, 2));
  }

  async assertAvailable(platform: string, settings: Partial<RateLimitSettings> = {}): Promise<void> {
    return await this.withFile(async () => {
      const merged = { ...RATE_LIMIT_DEFAULTS, ...settings };
      const data = await this.load();
      const rounds = data.daily[platform] ?? 0;
      if (rounds >= merged.max_rounds_per_day) {
        throw new RateLimitError(`平台 ${platform} 今日轮次已达上限 ${merged.max_rounds_per_day}`);
      }
    });
  }

  async recordSuccess(platform: string): Promise<void> {
    await this.withFile(async () => {
      const data = await this.load();
      data.daily[platform] = (data.daily[platform] ?? 0) + 1;
      await this.save(data);
    });
  }

  async status(): Promise<{ daily: Record<string, number> }> {
    return await this.withFile(async () => {
      const data = await this.load();
      return { daily: data.daily };
    });
  }
}
