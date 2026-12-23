/** 按平台发现现有 tab，attach/detach 并串行化同平台任务。绝不新开 tab。 */
import type { BrowserContext, Page } from "playwright";
import { CdpSession } from "./browser.ts";
import { PlaywrightChatPage } from "./chatpage.ts";
import type { ChatPlatformConfig } from "./config.ts";
import { TranscriptStore } from "./transcript.ts";
import { BrowserError } from "./errors.ts";
import { KeyedMutex } from "./locks.ts";
import { PlatformRateLimiter } from "./rate_limits.ts";
import { SessionStateStore } from "./session_state.ts";

export interface ChatResult {
  answer: string;
  cid: string;
  url: string;
  /** 发送之前网页里已有的上下文 token 数（这一轮的缓存前缀）。 */
  cachedTokens?: number;
}

export interface TargetRuntime {
  id: string;
  platform: string;
  page: Page;
  chat: PlaywrightChatPage;
  state: SessionStateStore;
  /** 逐轮流水账：计费口径的唯一来源（发进去的 + 答出来的）。 */
  transcript: TranscriptStore;
  cid: string;
  calls: number;
  busy: boolean;
  last_error: string;
  /** 不影响本轮回答、但调用方应该知道的警告（如上次会话已不存在）。 */
  warn: string;
}

export interface TargetStatus {
  id: string;
  platform: string;
  url: string;
  cid: string;
  calls: number;
  busy: boolean;
  error: string;
  warn: string;
}

export interface TargetSupervisorOptions {
  cdpUrl: string;
  platforms: ChatPlatformConfig[];
  stateDir: string;
  rateLimit?: { max_rounds_per_day?: number; platform_cooldown_s?: number };
  pollIntervalMs?: number;
  /** 发现 tab 停在平台首页而状态里有 cid 时，自动回到那个会话（默认 true）。 */
  autoResume?: boolean;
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
    const pendingResumes: Array<[TargetRuntime, string]> = [];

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
      const transcript = new TranscriptStore(this.opts.stateDir, platform.key);
      const record = await state.load();
      // 页面自己已经在某个会话里，就以页面为准（用户在手动浏览，不要拽回来）
      const pageCid = await chat.currentCid().catch(() => "");
      const runtime: TargetRuntime = {
        id,
        platform: platform.key,
        page,
        chat,
        state,
        transcript,
        cid: pageCid || record?.cid || "",
        calls: record?.calls ?? 0,
        busy: false,
        last_error: "",
        warn: "",
      };
      next.set(id, runtime);
      if (!pageCid && record?.cid && this.opts.autoResume !== false && platform.conversation_mode !== "none") {
        pendingResumes.push([runtime, record.cid]);
      }
    }

    // 先把运行时挂上再导航：resume 触发的 framenavigated 会再 reconcile 一次，
    // 那时同 tab 已经能按 existing 复用，不会再续接一遍。
    this.targets = next;
    for (const [runtime, cid] of pendingResumes) await this.resume(runtime, cid);
  }

  /** 回到上次的会话；会话真的没了就清掉失效 cid 并记一笔，不静默重发。 */
  private async resume(runtime: TargetRuntime, cid: string): Promise<void> {
    try {
      await runtime.chat.resume(cid);
      runtime.cid = cid;
      runtime.last_error = "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.warn = `续接 ${cid} 失败，已改用新会话：${message}`;
      runtime.cid = "";
      await runtime.state.clear();
    }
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
      warn: target.warn,
    }));
  }

  /** 当前挂着的 tab（诊断/测试用；不要拿去开新 tab）。 */
  pages(): Page[] {
    return [...this.targets.values()].map((target) => target.page);
  }

  missingTargets(): string[] {
    return [...this.missing];
  }

  /**
   * 只负责把文本送进网页并拿回原始回答；不解析/不执行工具块。
   * 工具块由 OpenAI 入口转成 tool_calls 交给外部客户端（如 pi）执行。
   */
  /** 这一页对话里已经发过哪些设定（只读，不动页面）。 */
  async setupState(platformKey: string): Promise<{ identity: boolean; tools: boolean }> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    return await target.chat.setupState();
  }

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
        // 计量口径在自己手里：我们发进去的 + 它答出来的，逐轮累积，不看 DOM。
        // DOM 只用来发现「会话被清空」（一条消息都没有）和「换了会话」（cid 变了）→ 累计归零。
        const cidBefore = await target.chat.currentCid().catch(() => "");
        const previous = await target.state.load();
        const size = await target.chat.conversationSize().catch(() => -1);
        const changedConversation = Boolean(cidBefore && previous?.cid && cidBefore !== previous.cid);
        if (size === 0 || changedConversation) await target.transcript.reset(cidBefore);
        if (size > 0 && (await target.transcript.contextTokens()) === 0) {
          // 账本还是空的但页面已有历史：先用页面下限当一次种子，之后纯自己累计。
          await target.transcript.seed(cidBefore, await target.chat.conversationTokens().catch(() => 0));
        }
        const cachedTokens = await target.transcript.contextTokens();
        await target.chat.send(text);
        const answer = await target.chat.waitAnswer(text);
        const cid = await target.chat.currentCid().catch(() => "");
        const url = target.page.url();
        target.cid = cid;
        await target.transcript.recordTurn({ cid: cid || cidBefore, sent: text, answer });
        if (cid) {
          const record = await target.state.save({ cid, url, calls: (previous?.calls ?? 0) + 1 });
          target.calls = record.calls;
        }
        await this.limiter.recordSuccess(platformKey);
        return { answer, cid, url, cachedTokens };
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
