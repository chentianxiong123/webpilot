/** 按平台发现现有 tab，attach/detach 并串行化同平台任务。绝不新开 tab。 */
import type { BrowserContext, Page } from "playwright";
import { CdpSession, activeOtherPage, checkFingerprint } from "./browser.ts";
import type { UploadPayload } from "./upload.ts";
import { PlaywrightChatPage } from "./chatpage.ts";
import type { ChatPlatformConfig } from "./config.ts";
import { SessionPool, sessionKey, type SessionEntry, type SessionSetup } from "./sessions.ts";
import { log } from "./log.ts";

/** 这一轮发的是哪一种设定：identity=自我介绍、tools=工具说明。 */
export type SetupStage = keyof SessionSetup;
import { BrowserError, WebPilotError } from "./errors.ts";
import { KeyedMutex } from "./locks.ts";
import { PlatformRateLimiter } from "./rate_limits.ts";


export interface ChatResult {
  answer: string;
  cid: string;
  url: string;
  /** 发送之前网页里已有的上下文 token 数（这一轮的缓存前缀）。 */
  cachedTokens?: number;
  /** 站点自己记的那笔（真实 token） */
  usage?: { prompt: number; completion: number; cached: number };
}

export interface TargetRuntime {
  id: string;
  platform: string;
  page: Page;
  chat: PlaywrightChatPage;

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

/**
 * 能整轮重试的错误码：页面僵死 / 站点没开始生成。
 * 不在这里的一律不重试：SelectorError（配置错）、CaptchaError、LoginExpiredError、
 * SessionLostError、PROTOCOL_VIOLATION、ANSWER_TRUNCATED——重试也只会再来一遍。
 */
const HEALABLE_ROUND = new Set(["TIMEOUT", "SEND_FAILED", "NO_ANSWER_STARTED"]);

/**
 * 附件优先、失败回退文本：返回**真正要发的文本**。
 *
 * 用户定的口径：能发文件就发文件，传不上去再退回复制整段文本。
 * 回退只发生在「上传这一步失败」（平台不收附件 / 口没配 / 上传卡住），
 * 上传成功就发原文本（通常是一句「历史在附件里」）。
 * 没有 `fallbackText` 就把上传错误原样抛出——不许静默丢附件。
 */
export async function sendWithFileFallback(
  upload: () => Promise<void>,
  cleanup: () => Promise<void>,
  text: string,
  fallbackText: string | undefined,
  label: string,
): Promise<string> {
  try {
    await upload();
    return text;
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    if (!fallbackText || fallbackText === "") {
      log(`  ⚠ ${label} 附件上传失败（${why}），且没有回退文本，直接报错`);
      throw error;
    }
    log(`  ⚠ ${label} 附件上传失败（${why}），回退成文本粘贴`);
    await cleanup();
    return fallbackText;
  }
}

/**
 * 整轮自愈：只对 `HEALABLE_ROUND` 里的错误码重试 **1 次**，不循环。
 * 老项目 `core/async_ask.py` 的做法是 mark_unhealthy + 新 page 整轮重走；
 * 我们不许新开 tab、不许 reload，等价物是同一页重发一遍。
 * 重试仍失败就照常抛错——不藏、不兜底。
 */
export async function runWithHeal<T>(
  label: string,
  once: () => Promise<T>,
  /** 还允许重试吗。已经开始往客户端吐流了就不许重来（会吐出重复内容）。 */
  canRetry: () => boolean = () => true,
): Promise<T> {
  try {
    return await once();
  } catch (error) {
    const code = error instanceof WebPilotError ? error.code : "";
    if (!HEALABLE_ROUND.has(code) || !canRetry()) throw error;
    log(`  ⚠ ${label} ${code}：整轮重试 1 次（同一页重发，站点上会多一条同样的用户消息）`);
    return await once();
  }
}

export interface TargetSupervisorOptions {
  cdpUrl: string;
  platforms: ChatPlatformConfig[];
  stateDir: string;
  rateLimit?: { max_rounds_per_day?: number };
  pollIntervalMs?: number;
  /** 发现 tab 停在平台首页而状态里有 cid 时，自动回到那个会话（默认 true）。 */
  autoResume?: boolean;
  /**
   * 平台没有打开的 tab 时自动开一个（默认 true）。
   * 老项目 `hub._ensure_page_locked` 就是这么做的：没有页面就 `context.new_page()`。
   * 每个平台每个进程只开一次（开了又被用户关掉就照常报「没有打开的 tab」，不跟他抢）。
   */
  autoOpenTabs?: boolean;
}

export class TargetSupervisor {
  private readonly opts: TargetSupervisorOptions;
  private cdp: CdpSession | null = null;
  private targets = new Map<string, TargetRuntime>();
  private readonly sessions: SessionPool;
  private locks = new KeyedMutex();
  private limiter: PlatformRateLimiter;
  private timer: NodeJS.Timeout | null = null;
  private missing = new Set<string>();
  /** 已经自动开过 tab 的平台（每平台只开一次）。 */
  private openedTabs = new Set<string>();
  private context: BrowserContext | null = null;
  private pendingReconcile: NodeJS.Timeout | null = null;
  private pageListeners = new WeakSet<Page>();
  private readonly onContextPage = (): void => { this.scheduleReconcile(); };

  constructor(opts: TargetSupervisorOptions) {
    if (opts.platforms.length === 0) throw new BrowserError("至少需要一个平台配置");
    this.opts = opts;
    this.sessions = new SessionPool(opts.stateDir);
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
      let matching = pages.filter((page) => page.url().includes(platform.page_url_contains));
      if (matching.length === 0) {
        // 老项目那套：平台没有页面就自己开一个（每平台每个进程只开一次，开了被关掉不重开）
        if (this.opts.autoOpenTabs !== false && !this.openedTabs.has(platform.key)) {
          this.openedTabs.add(platform.key);
          try {
            const context = this.context;
            if (!context) throw new BrowserError("CDP 浏览器没有可用 context");
            const fresh = await context.newPage();
            await fresh.goto(platform.url, { waitUntil: "domcontentloaded", timeout: 45_000 });
            log(`  ${platform.key} 没有打开的 tab，已自动开一个：${platform.url}`);
            pages.push(fresh);
            matching = [fresh];
          } catch (error) {
            log(`  ⚠ ${platform.key} 自动开 tab 失败：${error instanceof Error ? error.message : String(error)}`);
          }
        }
        if (matching.length === 0) {
          this.missing.add(platform.key);
          continue;
        }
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
      await checkFingerprint(page);
      const chat = new PlaywrightChatPage(page, platform);
      const record = await this.sessions.get(platform.key);
      // 页面自己已经在某个会话里，就以页面为准（用户在手动浏览，不要拽回来）
      const pageCid = await chat.currentCid().catch(() => "");
      const runtime: TargetRuntime = {
        id,
        platform: platform.key,
        page,
        chat,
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
      await this.sessions.clearPlatform(runtime.platform);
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
  /** 会话池快照（诊断/对账用）。 */
  async sessionStatus(): Promise<SessionEntry[]> {
    return await this.sessions.list();
  }

  /**
   * 对齐基线：拿页面现在的真实内容重算上下文起点。
   * 我们自己的流水是「从我开始记」算起；页面上的历史可能更早（换进程、用户手动聊过），
   * 这里就用页面量一次把起点对齐过去。
   */
  async rebaseSession(
    platformKey: string,
    mode: "max" | "page" | "turns" | "set" = "max",
    tokens?: number,
    sessionId?: string,
  ): Promise<{ platform: string; before: number; after: number; page: number; turns: number }> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    return await this.locks.run(platformKey, async () => {
      const key = sessionKey(platformKey, sessionId);
      const entry0 = await this.sessions.get(key);
      const before = entry0?.context_tokens ?? 0;
      const page = await target.chat.conversationTokens();
      // 站点会裁剪气泡（旧消息不渲染），页面量出来的只是**下限**；
      // 我们自己逐轮累加的流水是「发出去 + 收回来的」总量。默认取两者较大者。
      const after = mode === "set" && tokens !== undefined
        ? tokens
        : mode === "page" ? page : mode === "turns" ? before : Math.max(before, page);
      const entry = await this.sessions.rebase(key, after, { page });
      log(`  ${platformKey} 基线对齐[${mode}]：${before} → ${entry.context_tokens} token（页面现量 ${page}）`);
      return { platform: platformKey, before, after: entry.context_tokens, page, turns: entry.turns };
    });
  }

  /**
   * 这一页对话里已经发过哪些设定。**从会话池读，不扫页面**——
   * 站点会把旧气泡卸载，扫页面就会把老会话误判成新会话，然后每两句话重发一次工具说明。
   */
  /**
   * 这一页对话的设定状态 + 已经聊了几轮。
   * 键是**客户端给的会话 id**（`x-session-id`），粘性靠它；没带才退回按平台粘。
   */
  /** 压缩请求没带 session id：按指纹看它属于哪个会话（判定规则在 compaction_guard）。 */
  async rankSessions(blob: string): Promise<Array<{ sessionId: string; hits: number }>> {
    return await this.sessions.rankByProbes(blob);
  }

  /** 压缩完了：把压缩时绑定的 session id 记上，等同一个 id 的下一轮请求回来时换会话。 */
  async markRotation(platformKey: string, sessionId?: string): Promise<void> {
    await this.sessions.markRotation(platformKey, sessionId ?? "");
  }

  async handoverHash(platformKey: string, sessionId?: string): Promise<string> {
    return await this.sessions.getHandoverHash(sessionKey(platformKey, sessionId));
  }

  async markHandover(platformKey: string, sessionId: string | undefined, hash: string): Promise<void> {
    await this.sessions.setHandoverHash(sessionKey(platformKey, sessionId), hash);
  }

  async hasRotation(platformKey: string, sessionId?: string): Promise<boolean> {
    return await this.sessions.hasRotation(platformKey, sessionId ?? "");
  }

  async hasSession(platformKey: string, sessionId?: string): Promise<boolean> {
    return (await this.sessions.get(sessionKey(platformKey, sessionId))) !== null;
  }

  /**
   * 换会话：清空页面 → 这个平台的账本全作废 → 从 0 轮重开。
   * 必须连账本一起清：`setupState` 在页面为空时会去接手同平台其他会话的旧账，
   * 不清的话旧轮数会被接回来，设定就不重发了。
   */
  async rotate(platformKey: string, sessionId?: string): Promise<void> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    await this.locks.run(platformKey, async () => {
      target.busy = true;
      try {
        await target.chat.waitReady();
        await target.chat.ensureLoggedIn();
        await target.chat.newConversation();
        await this.sessions.clearPlatform(platformKey);
        await this.sessions.begin(sessionKey(platformKey, sessionId), {
          cid: "",
          url: target.page.url(),
          platform: platformKey,
          sessionId: sessionId ?? "",
        });
        await this.sessions.clearRotation(platformKey);
        target.cid = "";
        log(`  换会话：页面已清空、账本作废，从 0 轮重开（摘要当开场）`);
      } finally {
        target.busy = false;
      }
    });
  }

  async setupState(platformKey: string, sessionId?: string): Promise<{ identity: boolean; tools: boolean; turns: number }> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    const key = sessionKey(platformKey, sessionId);
    const entry = await this.sessions.get(key);
    if (entry && (entry.turns > 0 || entry.seeded)) return { ...entry.setup, turns: entry.turns };
    // 账本里没有（或者还是个空账）：**直接看页面**。
    // 页面里已经有字，说明这段对话早就在了——设定一定发过，这一轮不许再发。
    // 账本丢了、进程重起了、页面是用户自己先聊起来的，都走这一条。
    const existing = await target.chat.conversationTokens().catch(() => 0);
    if (existing > 0) {
      await this.sessions.seed(key, existing);
      const seeded = await this.sessions.get(key);
      return { ...(seeded?.setup ?? { identity: true, tools: true }), turns: seeded?.turns ?? 0 };
    }
    // 页面上是空的，但同一个平台上还有别的会话账（换了 id、客户端没带头）：按旧账报。
    const donor = (await this.sessions.list())
      .filter((item) => item.platform === platformKey && item.turns > 0)
      .sort((a, b) => b.last_used.localeCompare(a.last_used))[0];
    return donor ? { ...donor.setup, turns: donor.turns } : { identity: false, tools: false, turns: 0 };
  }

  async chat(
    platformKey: string,
    text: string,
    stage?: SetupStage | SetupStage[],
    sessionId?: string,
    opts: {
      probes?: string[];
      compaction?: boolean;
      onDelta?: (thinking: string, answer: string) => void;
      /** 本轮要上传的图片（走平台图片口，见 src/upload.ts）。 */
      images?: UploadPayload[];
      /** 本轮要上传的文档（交接文本走附件时用）。 */
      files?: UploadPayload[];
      /** 附件上传失败时改用这段文本重发（优先文件，失败回退粘贴）。 */
      fallbackText?: string;
    } = {},
  ): Promise<ChatResult> {
    const target = [...this.targets.values()].find((item) => item.platform === platformKey);
    if (!target) throw new BrowserError(`平台 ${platformKey} 没有打开的 tab`);
    const key = sessionKey(platformKey, sessionId);
    return await this.locks.run(platformKey, async () => {
      await this.limiter.assertAvailable(platformKey, this.opts.rateLimit);
      const waited = await this.limiter.waitAskInterval(platformKey, this.opts.rateLimit);
      if (waited > 0) log(`  ${platformKey} 提问前随机间隔 ${waited}ms（老项目那套）`);
      target.busy = true;
      target.last_error = "";
      // 共用一台电脑时：bringToFront 会把用户正在看的 tab 切走。先记下来，答完切回去。
      const userTab = await activeOtherPage(this.cdp?.pages() ?? [], target.page).catch(() => null);
      try {
        const t0 = Date.now();
        await target.chat.waitReady();
        await target.chat.ensureLoggedIn();
        log(`  ${target.platform} 就绪 ${Date.now() - t0}ms`);
        // 会话状态全在会话池里（老项目 SessionPool 那套）：设定发过没有、上下文累计多少，
        // 都由我们自己记。DOM 只在两处被问一句：会话是不是被清空了、cid 是不是变了。
        const platformKey = target.platform;
        const cidBefore = await target.chat.currentCid().catch(() => "");
        const previous = await this.sessions.get(key);
        // 会话什么时候开始、什么时候结束，由我们自己决定（老项目 SessionPool 的做法）。
        // **不看 DOM 里还剩几条消息**：站点会虚拟化/卸载气泡，数出来时多时少，
        // 拿它判断「是不是新会话」就会每问两句重发一遍设定。
        const backToHome = Boolean(previous?.cid) && !cidBefore; // 页面回到首页 = 开了新会话
        const switched = Boolean(cidBefore && previous?.cid && cidBefore !== previous.cid);
        // 压缩轮只是问一句摘要：它不许重置账本、不许动会话判定。
        if (!opts.compaction && (!previous || backToHome || switched)) {
          // 同一个页面上换了个 session id（新开 pi 会话、或客户端没带头）：
          // 页面还是那一页，对话还在，账本要从旧账本接手，别当成 0 轮新会话。
          const donor = backToHome || switched
            ? undefined
            : (await this.sessions.list())
              .filter((entry) => entry.platform === platformKey && entry !== previous && entry.turns > 0)
              .sort((a, b) => b.last_used.localeCompare(a.last_used))[0];
          await this.sessions.begin(key, {
            cid: cidBefore,
            url: target.page.url(),
            platform: platformKey,
            sessionId: sessionId ?? "",
          });
          if (donor) {
            await this.sessions.adopt(key, donor);
            log(`  会话 ${sessionId || "(未带)"} 接手页面上的旧账：轮=${donor.turns} 上下文=${donor.context_tokens} token`);
          } else {
            // 页面里已经有历史（换进程接手/用户手动聊过）→ 用下限当起点，并认定设定已发。
            const existing = await target.chat.conversationTokens().catch(() => 0);
            if (existing > 0) await this.sessions.seed(key, existing);
          }
        }
        const cachedTokens = (await this.sessions.get(key))?.context_tokens ?? 0;
        // 已经往客户端吐过流了就不许整轮重来（客户端会看到重复内容）。
        let streamedAny = false;
        const onDelta = opts.onDelta
          ? (thinking: string, answer: string): void => {
            if (thinking !== "" || answer !== "") streamedAny = true;
            opts.onDelta!(thinking, answer);
          }
          : undefined;
        /** 一轮 = 发 + 等。重试时整轮重来。 */
        const askOnce = async (): Promise<{ answer: string; thinking: string }> => {
          // 图片先上传（平台图片口），再发文本：站点是「先附件后发送」的时序。
          if (opts.images && opts.images.length > 0) {
            await target.chat.uploadImages(opts.images);
            log(`  ${target.platform} 已上传 ${opts.images.length} 张图：${opts.images.map((img) => img.name).join(", ")}`);
          }
          // 交接文档优先走附件；传不上去就回退成整段文本粘贴（用户定的兜底口径）。
          const textToSend = opts.files && opts.files.length > 0
            ? await sendWithFileFallback(
              async () => {
                await target.chat.uploadPayloads(opts.files!, "doc");
                log(`  ${target.platform} 已上传 ${opts.files!.length} 个附件：${opts.files!.map((f) => f.name).join(", ")}`);
              },
              () => target.chat.clearPendingUploads().catch(() => undefined),
              text,
              opts.fallbackText,
              target.platform,
            )
            : text;
          await target.chat.send(textToSend);
          log(`  ${target.platform} 已发送 ${Date.now() - t0}ms（缓存前缀 ${cachedTokens} token）`);
          // 发出去了就把设定标记记上（页面里已经有了，后面别再重复发）。
          if (stage) {
            const patch: Partial<SessionSetup> = {};
            for (const s of Array.isArray(stage) ? stage : [stage]) patch[s] = true;
            await this.sessions.markSetup(key, patch);
          }
          if (onDelta) {
            const streamed = await target.chat.waitAnswerStream(text, onDelta);
            return { answer: streamed.answer, thinking: streamed.thinking };
          }
          const answer = await target.chat.waitAnswer(text);
          const thinking = await target.chat.thinkingText().catch((error: unknown) => {
            log(`  ${target.platform} 思考区没读出来：${error instanceof Error ? error.message : String(error)}`);
            return "";
          });
          return { answer, thinking };
        };
        let answer: string;
        let thinking: string;
        try {
          // 自愈分级照老项目 docs/platform-contract.md B6：页面僵死/站点没开始 → 重试 1 次；
          // 配置错、登录失效、验证码、协议违规一律不重试。
          ({ answer, thinking } = await runWithHeal(target.platform, askOnce, () => !streamedAny));
        } catch (error) {
          // 发进去了就得记账：那些字确实进了网页，模型之后每一轮都要重读。
          // 回答没拿到就按 0 算（宁少不多，不造账），然后把错原样抛出去。
          await this.sessions.recordTurn(key, {
            platform: platformKey,
            sessionId: sessionId ?? "",
            cid: cidBefore,
            url: target.page.url(),
            sent: text,
            answer: "",
            ...(opts.compaction ? { countTurn: false } : {}),
          });
          throw error;
        }
        log(`  ${target.platform} 收到回答 ${Date.now() - t0}ms（${answer.length} 字${thinking ? ` + 思考区 ${thinking.length} 字` : ""}）`);
        const cid = await target.chat.currentCid().catch(() => "");
        const url = target.page.url();
        target.cid = cid;
        const entry = await this.sessions.recordTurn(key, {
          platform: platformKey,
          sessionId: sessionId ?? "",
          cid: cid || cidBefore,
          url,
          sent: text,
          answer,
          thinking,
          ...(opts.compaction ? { countTurn: false } : {}),
          ...(stage === "identity" ? { title: text.split("\n")[0] ?? "" } : {}),
        });
        target.calls = entry.calls;
        // 压缩轮那串是摘要 payload，不是对话内容，别记成指纹（会污染别的会话的比对）。
        if (!opts.compaction && opts.probes && opts.probes.length > 0) await this.sessions.addProbes(key, opts.probes);
        await this.limiter.recordSuccess(platformKey);
        return { answer, cid, url, cachedTokens };
      } catch (error) {
        target.last_error = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        target.busy = false;
        // 答完把用户自己的 tab 还给他（我们只在他背后问了一句）
        if (userTab) await userTab.bringToFront().catch(() => undefined);
      }
    });
  }
}
