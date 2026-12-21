/** 平台冷却 + 每日轮次上限。状态落盘，进程重启继续生效。 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RateLimitError } from "./errors.ts";
import { KeyedMutex } from "./locks.ts";

interface LimitsFile {
  date: string;
  daily: Record<string, number>;
  cooldown_until: Record<string, number>;
}

function today(now: () => number): string {
  return new Date(now()).toISOString().slice(0, 10);
}

export interface RateLimitSettings {
  max_rounds_per_day: number;
  platform_cooldown_s: number;
}

const DEFAULTS: RateLimitSettings = { max_rounds_per_day: 40, platform_cooldown_s: 300 };

export class PlatformRateLimiter {
  private readonly file: string;
  private readonly now: () => number;
  private readonly mutex = new KeyedMutex();

  constructor(stateDir: string, now: () => number = () => Date.now()) {
    this.file = join(stateDir, "limits.json");
    this.now = now;
  }

  private async load(): Promise<LimitsFile> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as Partial<LimitsFile>;
      const date = today(this.now);
      if (parsed.date !== date) return { date, daily: {}, cooldown_until: {} };
      return {
        date,
        daily: parsed.daily ?? {},
        cooldown_until: parsed.cooldown_until ?? {},
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { date: today(this.now), daily: {}, cooldown_until: {} };
      }
      throw error;
    }
  }

  private async save(data: LimitsFile): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(data, null, 2), "utf8");
  }

  async assertAvailable(platform: string, settings: Partial<RateLimitSettings> = {}): Promise<void> {
    return await this.mutex.run("limits", async () => {
      const merged = { ...DEFAULTS, ...settings };
      const data = await this.load();
      const until = data.cooldown_until[platform] ?? 0;
      if (until > this.now()) {
        const seconds = Math.ceil((until - this.now()) / 1000);
        throw new RateLimitError(`平台 ${platform} 冷却中（剩余 ${seconds}s）`);
      }
      const rounds = data.daily[platform] ?? 0;
      if (rounds >= merged.max_rounds_per_day) {
        throw new RateLimitError(`平台 ${platform} 今日轮次已达上限 ${merged.max_rounds_per_day}`);
      }
    });
  }

  async recordSuccess(platform: string): Promise<void> {
    await this.mutex.run("limits", async () => {
      const data = await this.load();
      data.daily[platform] = (data.daily[platform] ?? 0) + 1;
      delete data.cooldown_until[platform];
      await this.save(data);
    });
  }

  async recordFailure(platform: string, settings: Partial<RateLimitSettings> = {}): Promise<void> {
    const merged = { ...DEFAULTS, ...settings };
    if (merged.platform_cooldown_s <= 0) return;
    await this.mutex.run("limits", async () => {
      const data = await this.load();
      data.cooldown_until[platform] = this.now() + merged.platform_cooldown_s * 1000;
      await this.save(data);
    });
  }

  async status(): Promise<{ daily: Record<string, number>; cooldown_s: Record<string, number> }> {
    return await this.mutex.run("limits", async () => {
      const data = await this.load();
      const cooldown_s: Record<string, number> = {};
      for (const [platform, until] of Object.entries(data.cooldown_until)) {
        const seconds = Math.ceil((until - this.now()) / 1000);
        if (seconds > 0) cooldown_s[platform] = seconds;
      }
      return { daily: data.daily, cooldown_s };
    });
  }
}
