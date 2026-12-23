/** 按平台发现现有 tab，attach/detach 并串行化同平台任务。绝不新开 tab。 */
import type { BrowserContext, Page } from "playwright";
import { CdpSession } from "./browser.ts";
import { PlaywrightChatPage } from "./chatpage.ts";
import type { ChatPlatformConfig } from "./config.ts";
import { BrowserError } from "./errors.ts";
import { KeyedMutex } from "./locks.ts";
import { PlatformRateLimiter } from "./rate_limits.ts";
import { SessionStateStore } from "./session_state.ts";

export interface ChatResult {
  answer: string;
  cid: string;
  url: string;
}

export interface TargetRuntime {
  id: string;
  platform: string;
  page: Page;
  chat: PlaywrightChatPage;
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
  private context: BrowserContext | null = null;
  private pendingReconcile: NodeJS.Timeout | null = null;
  private pageListeners = new WeakSet<Page>();
  private readonly onContextPage = (): void => { this.scheduleReconcile(); };

  constructor(opts: TargetSupervisorOptions) {
    if (opts.platforms.length === 0) throw new BrowserError("至少需要一个平台配置");
    this.opts = opts;
    this.limiter = new PlatformRateLimiter(opts.stateDir);
  }

  async start(): Promise<void> {
    this.cdp = new CdpSession(this.opts.cdpUrl);
    await this.cdp.connect();
    this.context = this.cdp.getContext();
    // 事件驱动：新 tab / tab 切换 URL 都会立刻 reconcile，不再靠固定轮询
    this.context.on("page", this.onContextPage);
    this.attachPageListeners(this.context.pages());
    await this.reconcile();
    // pollIntervalMs 只在显式配置时作为兜底轮询；默认 0 = 纯事件驱动
    const interval = this.opts.pollIntervalMs ?? 0;
    if (interval > 0) {
      this.timer = setInterval(() => { this.scheduleReconcile(); }, interval);
      this.timer.unref?.();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.pendingReconcile) clearTimeout(this.pendingReconcile);
    this.pendingReconcile = null;
    this.context?.off("page", this.onContextPage);
    this.context = null;
    this.targets.clear();
    this.cdp?.disconnect();
    this.cdp = null;
  }

  /** 给每个 tab 挂 close / framenavigated 监听：关 tab、URL 跳转都会触发 reconcile。 */
  private attachPageListeners(pages: Page[]): void {
    for (const page of pages) {
      if (this.pageListeners.has(page)) continue;
      this.pageListeners.add(page);
      page.on("close", () => this.scheduleReconcile());
      page.on("framenavigated", () => this.scheduleReconcile());
    }
  }

  /** 合并同一轮事件（一次操作可能连续触发多个事件），只排一次 reconcile。 */
  private scheduleReconcile(): void {
    if (this.pendingReconcile) return;
    this.pendingReconcile = setTimeout(() => {
      this.pendingReconcile = null;
      void this.reconcile().catch(() => undefined);
    }, 0);
    this.pendingReconcile.unref?.();
  }

  async reconcile(): Promise<void> {
    if (!this.cdp) throw new BrowserError("尚未启动 CDP");
    const pages = this.cdp.pages();
    this.attachPageListeners(pages);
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
      const existing = [...this.targets.values()].find(
        (item) => item.platform === platform.key && item.page === page,
      );
      if (existing) {
        // 同一 tab 的 URL 可能从首页跳到 /chat/<cid>；复用运行时，不清 busy/状态
        existing.id = id;
        next.set(id, existing);
        continue;
      }
      const chat = new PlaywrightChatPage(page, platform);
      const state = new SessionStateStore(this.opts.stateDir, platform.key);
      const record = await state.load();
      next.set(id, {
        id,
        platform: platform.key,
        page,
        chat,
        state,
        cid: record?.cid ?? "",
        calls: record?.calls ?? 0,
        busy: false,
        last_error: "",
      });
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

  /**
   * 只负责把文本送进网页并拿回原始回答；不解析/不执行工具块。
   * 工具块由 OpenAI 入口转成 tool_calls 交给外部客户端（如 pi）执行。
   */
  async chat(platformKey: string, text: string): Promise<ChatResult> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    return await this.locks.run(platformKey, async () => {
      await this.limiter.assertAvailable(platformKey, this.opts.rateLimit);
      target.busy = true;
      target.last_error = "";
      try {
        await target.chat.waitReady();
        await target.chat.ensureLoggedIn();
        await target.chat.send(text);
        const answer = await target.chat.waitAnswer(text);
        const cid = await target.chat.currentCid().catch(() => "");
        const url = target.page.url();
        target.cid = cid;
        if (cid) {
          const previous = await target.state.load();
          const record = await target.state.save({
            cid,
            url,
            calls: (previous?.calls ?? 0) + 1,
          });
          target.calls = record.calls;
        }
        await this.limiter.recordSuccess(platformKey);
        return { answer, cid, url };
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
