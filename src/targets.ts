/** 按平台发现现有 tab，attach/detach 并串行化同平台任务。绝不新开 tab。 */
import type { Page } from "playwright";
import { CdpSession } from "./browser.ts";
import { PlaywrightChatPage } from "./chatpage.ts";
import { ChatAgentLoop, type ChatAgentOptions, type ChatAgentResult } from "./chat_agent.ts";
import type { ChatPlatformConfig } from "./config.ts";
import { BrowserError } from "./errors.ts";
import { KeyedMutex } from "./locks.ts";
import { PlatformRateLimiter } from "./rate_limits.ts";
import { SessionStateStore } from "./session_state.ts";

export interface TargetRuntime {
  id: string;
  platform: string;
  page: Page;
  chat: PlaywrightChatPage;
  loop: ChatAgentLoop;
  state: SessionStateStore;
  cid: string;
  calls: number;
  busy: boolean;
  last_error: string;
}

export interface TargetStatus {
  id: string;
  platform: string;
  url: string;
  cid: string;
  calls: number;
  busy: boolean;
  error: string;
}

export interface TargetSupervisorOptions {
  cdpUrl: string;
  platforms: ChatPlatformConfig[];
  stateDir: string;
  agent: Omit<ChatAgentOptions, "state">;
  rateLimit?: { max_rounds_per_day?: number; platform_cooldown_s?: number };
  pollIntervalMs?: number;
}

export class TargetSupervisor {
  private readonly opts: TargetSupervisorOptions;
  private cdp: CdpSession | null = null;
  private targets = new Map<string, TargetRuntime>();
  private locks = new KeyedMutex();
  private limiter: PlatformRateLimiter;
  private timer: NodeJS.Timeout | null = null;
  private missing = new Set<string>();

  constructor(opts: TargetSupervisorOptions) {
    if (opts.platforms.length === 0) throw new BrowserError("至少需要一个平台配置");
    this.opts = opts;
    this.limiter = new PlatformRateLimiter(opts.stateDir);
  }

  async start(): Promise<void> {
    this.cdp = new CdpSession(this.opts.cdpUrl);
    await this.cdp.connect();
    await this.reconcile();
    const interval = this.opts.pollIntervalMs ?? 2_000;
    this.timer = setInterval(() => { void this.reconcile().catch(() => undefined); }, interval);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.targets.clear();
    this.cdp?.disconnect();
    this.cdp = null;
  }

  async reconcile(): Promise<void> {
    if (!this.cdp) throw new BrowserError("尚未启动 CDP");
    const pages = this.cdp.pages();
    const next = new Map<string, TargetRuntime>();

    for (const platform of this.opts.platforms) {
      const matching = pages.filter((page) => page.url().includes(platform.page_url_contains));
      if (matching.length === 0) {
        this.missing.add(platform.key);
        continue;
      }
      this.missing.delete(platform.key);
      const page = matching[matching.length - 1]!;
      const id = `${platform.key}:${page.url()}`;
      const existing = this.targets.get(id);
      if (existing && existing.page === page) {
        next.set(id, existing);
        continue;
      }
      const chat = new PlaywrightChatPage(page, platform);
      const state = new SessionStateStore(this.opts.stateDir, platform.key);
      const loop = new ChatAgentLoop(chat, { ...this.opts.agent, state });
      const record = await state.load();
      next.set(id, {
        id,
        platform: platform.key,
        page,
        chat,
        loop,
        state,
        cid: record?.cid ?? "",
        calls: record?.calls ?? 0,
        busy: false,
        last_error: "",
      });
    }

    for (const [id, target] of next) {
      const previous = this.targets.get(id);
      if (previous && previous.page !== target.page) {
        // 页面已被替换；旧 loop 不可继续使用，直接丢弃引用
      }
    }
    this.targets = next;
  }

  status(): TargetStatus[] {
    return [...this.targets.values()].map((target) => ({
      id: target.id,
      platform: target.platform,
      url: target.page.url(),
      cid: target.cid,
      calls: target.calls,
      busy: target.busy,
      error: target.last_error,
    }));
  }

  missingTargets(): string[] {
    return [...this.missing];
  }

  async prompt(platformKey: string, text: string): Promise<ChatAgentResult> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    return await this.locks.run(platformKey, async () => {
      await this.limiter.assertAvailable(platformKey, this.opts.rateLimit);
      target.busy = true;
      target.last_error = "";
      try {
        const result = await target.loop.run(text);
        target.cid = result.cid;
        const record = await target.state.load();
        target.calls = record?.calls ?? target.calls + 1;
        await this.limiter.recordSuccess(platformKey);
        return result;
      } catch (error) {
        target.last_error = error instanceof Error ? error.message : String(error);
        await this.limiter.recordFailure(platformKey, this.opts.rateLimit);
        throw error;
      } finally {
        target.busy = false;
      }
    });
  }
}
