/** 真网页聊天页驱动：选输入/拟人点击打字、判稳、登录态、拖拽上传、URL/标题续接。 */
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Locator, Page } from "playwright";
import {
  BrowserError,
  CaptchaError,
  LoginExpiredError,
  SelectorError,
  SessionLostError,
  UploadError,
  WebPilotError,
} from "./errors.ts";
import {
  DEFAULT_PLATFORM,
  selectorCandidates,
  type ChatPlatformConfig,
  type SelectorValue,
} from "./config.ts";
import { ReentrantInputLock } from "./locks.ts";
import { assertUploads, type UploadLimits, type UploadPayload } from "./upload.ts";
import { log } from "./log.ts";
import { estimateTokens } from "./usage.ts";
import { awaitAnswer, awaitAnswerStream, installStreamWait, installWait, type PageStreamConfig } from "./page_wait.ts";

interface AnswerBaseline {
  count: number;
  last: string;
  prompt: string;
  /** 发送前已有的用户消息条数：用户行数量增长比文本比对可靠得多（markdown 会改写文本） */
  users: number;
  /** 发送前最后一个回答气泡自带的时间戳（有就拿来判新回答）。 */
  stamp: string;
  /** 是否成功在页面里钉住了「发送前最后一个回答节点」。 */
  pinned: boolean;
}

/** 上传口：文档口 / 图片口（老项目 `_choose_upload_target(kind)` 那个 kind）。 */
export type UploadKind = "doc" | "image";
export type { UploadPayload };

const inputGuard = new ReentrantInputLock();

function norm(text: string): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

/**
 * 用户消息文本归一化：网页把输入按 markdown 渲染，`1. bash` 变成 <ol><li> 后 innerText
 * 不再带 "1." 前缀，直接比对会永远不相等。这里两边都去掉行首 markdown 标记再折叠空白。
 */
/**
 * 用户消息的两种可比形态：仅折叠空白（站点保留原文）与再去掉行首 markdown 标记
 * （站点把输入当 markdown 渲染，`1. bash` 变成 <ol> 后 innerText 不再带 "1."）。
 * 两个站点行为不一致，比对时两种形态都试。
 */
export function promptVariants(value: string): string[] {
  const collapsed = (value || "").replace(/\s+/g, " ").trim();
  const stripped = normPromptText(value);
  return collapsed === stripped ? [collapsed] : [collapsed, stripped];
}

export function normPromptText(value: string): string {
  return (value || "")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, ""))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randInt(min: number, max: number): number {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  return Math.floor(Math.random() * Math.max(1, hi - lo + 1)) + lo;
}

function effective(cfg: ChatPlatformConfig): ChatPlatformConfig & typeof DEFAULT_PLATFORM {
  return { ...DEFAULT_PLATFORM, ...cfg };
}

export const DEFAULT_WEBSEARCH_BAR = '[class*="chatContentWebSearch"]';
export const DEFAULT_WEBSEARCH_REF = '[class*="reference-popover" i]';

/**
 * 每张 page 一个流式回调槽。必须是 per page 的：
 * 同一个 page 上可能建好几个 PlaywrightChatPage（换配置、换平台），
 * Playwright 对同名 exposeFunction 第二次直接抛错。
 * 槽里存的是“当前这一轮的回调”，绑定只注册一次，每轮换槽内容。
 */
const streamEmitSlots = new WeakMap<Page, { emit: ((thinking: string, answer: string) => void) | null }>();

/**
 * 上一次落点的鼠标坐标。CDP 的鼠标位置是**浏览器全局状态**，所以记在模块级，
 * 不是每个 page 一份——输入本来就被 inputGuard 全局串行了。
 *
 * 真人连点两下，第二下是从第一下的落点出发的；每次都用「目标 ±(120,80)」当起点，
 * 等于每次都从屏幕角落瞬移过去，轨迹起点永远是随机的，这本身就是特征。
 */
let lastMousePoint: { x: number; y: number } | null = null;

/** 轨迹起点：有上一次落点就从那儿出发（带一点手腕抖动），没有才用老的随机偏移。 */
export function trajectoryStart(
  target: { x: number; y: number },
  last: { x: number; y: number } | null,
  rand: (min: number, max: number) => number,
): { x: number; y: number } {
  if (last) return { x: last.x + rand(-14, 14), y: last.y + rand(-12, 12) };
  return { x: target.x + rand(-120, 120), y: target.y + rand(-80, 80) };
}

export class PlaywrightChatPage {
  private baseline: AnswerBaseline | null = null;
  readonly page: Page;
  readonly config: ChatPlatformConfig;

  constructor(page: Page, config: ChatPlatformConfig) {
    if (!page) throw new WebPilotError("CONFIG", "缺少 page");
    if (!config.key) throw new WebPilotError("CONFIG", "缺少平台 key");
    this.page = page;
    this.config = config;
  }

  private cfg(): ChatPlatformConfig & typeof DEFAULT_PLATFORM {
    return effective(this.config);
  }

  /** 逐个候选 selector 找第一个可见元素；timeoutMs=0 表示只查一次。 */
  private async firstVisible(value: SelectorValue | undefined, timeoutMs = 0): Promise<Locator | null> {
    const selectors = selectorCandidates(value);
    if (selectors.length === 0) return null;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (const sel of selectors) {
        const loc = this.page.locator(sel);
        const count = await loc.count().catch(() => 0);
        for (let i = 0; i < Math.min(count, 15); i += 1) {
          const candidate = loc.nth(i);
          if (await candidate.isVisible().catch(() => false)) return candidate;
        }
      }
      if (Date.now() >= deadline) return null;
      await sleep(50);
    }
  }

  private async visibleLocators(sel: string): Promise<Locator[]> {
    const loc = this.page.locator(sel);
    const count = await loc.count().catch(() => 0);
    const out: Locator[] = [];
    for (let i = 0; i < Math.min(count, 30); i += 1) {
      const candidate = loc.nth(i);
      if (await candidate.isVisible().catch(() => false)) out.push(candidate);
    }
    return out;
  }

  /** 选输入框：配置候选 + contenteditable/role=textbox/textarea 兜底；可按面积取最大。 */
  private async pickInput(timeoutMs = 15_000): Promise<Locator> {
    const cfg = this.cfg();
    const selectors = [
      ...selectorCandidates(this.config.input_selector),
      '[contenteditable="true"]',
      '[role="textbox"]',
      "textarea",
    ];
    const seen = new Set<string>();
    const unique = selectors.filter((sel) => {
      if (seen.has(sel)) return false;
      seen.add(sel);
      return true;
    });
    const deadline = Date.now() + timeoutMs;
    while (true) {
      for (const sel of unique) {
        const visible = await this.visibleLocators(sel);
        if (visible.length === 0) continue;
        if (cfg.pick_largest_input && visible.length > 1) {
          let best = visible[0]!;
          let area = -1;
          for (const candidate of visible) {
            const box = await candidate.boundingBox().catch(() => null);
            const current = box ? box.width * box.height : 0;
            if (current > area) {
              area = current;
              best = candidate;
            }
          }
          return best;
        }
        return visible[0]!;
      }
      if (Date.now() >= deadline) {
        throw new SelectorError(`平台 ${this.config.key} 未找到聊天输入框（selector=${JSON.stringify(this.config.input_selector)}）`);
      }
      await sleep(100);
    }
  }

  async waitReady(): Promise<void> {
    const selectors = selectorCandidates(this.config.ready_selector);
    if (selectors.length === 0) return;
    const loc = await this.firstVisible(this.config.ready_selector, this.cfg().ready_timeout_ms);
    if (!loc) {
      throw new SelectorError(`平台 ${this.config.key} 页面就绪选择器未出现: ${JSON.stringify(this.config.ready_selector)}`);
    }
  }

  async currentCid(): Promise<string> {
    const cfg = this.cfg();
    if (cfg.conversation_mode === "none") return "";
    if (cfg.conversation_mode === "url") {
      const pattern = new RegExp(cfg.conversation_id_pattern!);
      const match = pattern.exec(this.page.url());
      return match?.[1] ?? "";
    }
    for (const sel of selectorCandidates(this.config.sidebar_active_selector)) {
      const loc = this.page.locator(sel).first();
      const text = await loc.textContent({ timeout: 2_000 }).catch(() => null);
      if (text) return norm(text);
    }
    for (const sel of selectorCandidates(this.config.sidebar_item_selector)) {
      const items = this.page.locator(sel);
      const count = await items.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        if (await item.evaluate((el) => el.classList.contains("active")).catch(() => false)) {
          return norm((await item.textContent()) ?? "");
        }
      }
    }
    return "";
  }

  async resume(cid: string): Promise<void> {
    if (!cid) throw new SessionLostError("续接 cid 为空，拒绝继续");
    const cfg = this.cfg();
    if (cfg.conversation_mode === "none") {
      throw new SessionLostError(`平台 ${this.config.key} 配置为 conversation_mode=none，不支持续接`);
    }
    await this.waitReady();

    if (cfg.conversation_mode === "url") {
      const fmt = this.config.conversation_url_fmt!;
      const base = new URL(this.config.url).origin;
      const url = fmt.replaceAll("{base}", base).replaceAll("{base_url}", base).replaceAll("{id}", encodeURIComponent(cid));
      await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await this.waitReady();
      const current = await this.currentCid();
      if (current !== cid) {
        throw new SessionLostError(`续接后 cid 不一致：期望 ${cid}，当前 ${current || "(空)"}`);
      }
      const messageSelectors = selectorCandidates(this.config.message_selector);
      let messages = 0;
      for (const sel of messageSelectors) {
        messages += await this.page.locator(sel).count().catch(() => 0);
      }
      if (messages === 0 && this.config.assistant_selector) {
        throw new SessionLostError(`续接后会话无历史内容: ${cid}`);
      }
      return;
    }

    // title 模式：在侧边栏找匹配标题并点击，再复核当前标题
    await this.waitReady();
    const current = await this.currentCid();
    if (current === cid) return;
    let clicked = false;
    for (const sel of selectorCandidates(this.config.sidebar_item_selector)) {
      const items = this.page.locator(sel);
      const count = await items.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const item = items.nth(i);
        const title = norm((await item.textContent().catch(() => "")) ?? "");
        // 侧边栏截断标题：完整 prompt 以它开头也算命中（老项目同款前缀匹配）
        if (title === cid || title.startsWith(cid) || cid.startsWith(title)) {
          await this.humanClick(item);
          clicked = true;
          break;
        }
      }
      if (clicked) break;
    }
    if (!clicked) throw new SessionLostError(`侧边栏找不到会话「${cid.slice(0, 30)}」`);
    await this.waitHistoryRendered();
    await this.waitReady();
    const deadline = Date.now() + 10_000;
    let after = "";
    while (Date.now() < deadline) {
      after = await this.currentCid();
      if (after && (after === cid || after.startsWith(cid) || cid.startsWith(after))) return;
      await sleep(50);
    }
    throw new SessionLostError(`切换会话后标题不一致：期望「${cid}」当前「${after || "(空)"}」`);
  }

  /** 点会话后等消息区真渲染出内容（事件驱动，最多 30s；不猜时间）。 */
  private async waitHistoryRendered(timeoutMs = 30_000): Promise<void> {
    const selectors = selectorCandidates(this.config.message_selector);
    if (selectors.length === 0) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const rendered = await this.page.evaluate((selectors) => {
        for (const sel of selectors) {
          for (const el of Array.from(document.querySelectorAll(sel))) {
            const text = ((el as HTMLElement).innerText || "").trim();
            if (text) return true;
          }
        }
        return false;
      }, selectors);
      if (rendered) return;
      await this.waitForDomEvent(200);
    }
    throw new SessionLostError(`平台 ${this.config.key} 会话切换后消息区一直是空的`);
  }

  /**
   * 这个会话还活着吗（消息区有没有历史内容）。
   * 平台对失效会话静默降级、不报错也不重定向，唯一可靠信号就是「消息区渲染出东西了」。
   */
  async sessionAlive(timeoutMs = 30_000): Promise<boolean> {
    try {
      await this.waitHistoryRendered(timeoutMs);
      return true;
    } catch {
      return false;
    }
  }

  /** 输入框被下拉/遮罩挡住时按 Escape + 点击空白；3 次仍挡住明确报错。 */
  private async dismissOverlays(box: Locator): Promise<void> {
    const bb = await box.boundingBox().catch(() => null);
    if (!bb) return;
    const tx = bb.x + bb.width / 2;
    const ty = bb.y + bb.height / 2;
    const blockerAt = (point: [number, number]): string => {
      const [x, y] = point;
      const el = document.elementFromPoint(x!, y!);
      if (!el) return "";
      const inp = document.querySelector('textarea, input, [contenteditable="true"]');
      if (inp && (inp === el || inp.contains(el) || el.contains(inp))) return "";
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return "";
      const cls = typeof el.className === "string" ? el.className : "";
      const overlay = /dropdown|modal|overlay|popover|menu|popup|drawer|mask|pop/i.test(cls)
        || el.getAttribute("role") === "dialog" || el.getAttribute("role") === "menu";
      if (!overlay) return "";
      return (cls || el.tagName).slice(0, 80);
    };
    for (let i = 0; i < 3; i += 1) {
      const blocker = await this.page.evaluate(blockerAt, [tx, ty] as [number, number]);
      if (!blocker) return;
      await this.page.keyboard.press("Escape").catch(() => undefined);
      await this.page.mouse.click(4, 4).catch(() => undefined);
      await sleep(400);
    }
    const still = await this.page.evaluate(blockerAt, [tx, ty] as [number, number]);
    if (still) throw new BrowserError(`输入框被浮层遮挡且无法关闭: ${JSON.stringify(still)}`);
  }

  /** 拟人点击：先拿浏览器级输入锁（鼠标是全局状态，跨页面必须串行）。 */
  private async humanClick(box: Locator): Promise<void> {
    await inputGuard.run(async () => {
      await this.humanClickLocked(box);
    });
  }

  /**
   * 拟人点击：CDP 缓动轨迹 + 同坐标按下/抬起，全程不碰 Playwright 的 click。
   *
   * 为什么不用 `box.click()`：它动手前要等「元素两帧坐标不变」（stability 检查）。
   * 长文本刚贴进编辑器时布局一直在抖，这个检查等不到就崩——真机踩过：
   * 贴 10596 字 → 点发送等 8s 超时 → 再 scrollIntoView 等 3s 超时 → 整轮 500。
   * 崩的位置还跟真正的问题无关（按钮其实是好的）。
   *
   * 位置我们自己算（先瞬时滚进视口，不等待），点没点上由 confirmSent 验证：
   * 点了没反应会明确报 SEND_FAILED，比「点击超时」有用。
   */
  private async humanClickLocked(box: Locator): Promise<void> {
    await this.page.bringToFront().catch(() => undefined);
    // 瞬时滚进视口：scrollIntoView 是同步的，不等动画也不等布局稳定
    await box
      .evaluate((el) => (el as HTMLElement).scrollIntoView({ block: "center", inline: "nearest" }))
      .catch(() => undefined);
    const bb = await box.boundingBox();
    if (!bb) throw new BrowserError(`点击失败: 元素没有位置（不在视口里或已移除）`);
    const tx = bb.x + bb.width / 2;
    const ty = bb.y + bb.height / 2;
    const session = await this.page.context().newCDPSession(this.page);
    try {
      const start = trajectoryStart({ x: tx, y: ty }, lastMousePoint, randInt);
      const x = start.x;
      const y = start.y;
      const steps = randInt(12, 22);
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps;
        const ease = 1 - (1 - t) ** 3;
        const cx = x + (tx - x) * ease + (Math.random() * 3 - 1.5);
        const cy = y + (ty - y) * ease + (Math.random() * 3 - 1.5);
        await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
        await sleep(randInt(8, 20));
      }
      await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: tx, y: ty });
      log(`  鼠标：${steps} 步缓动轨迹 (${Math.round(x)}, ${Math.round(y)}) → (${Math.round(tx)}, ${Math.round(ty)})`);
      await sleep(randInt(40, 120));
      // 按住多久松手：老项目 30~80ms
      await session.send("Input.dispatchMouseEvent", { type: "mousePressed", x: tx, y: ty, button: "left", clickCount: 1 });
      await sleep(randInt(30, 80));
      await session.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: tx, y: ty, button: "left", clickCount: 1 });
      // 记下落点：下一次点击从这里出发
      lastMousePoint = { x: tx, y: ty };
    } catch (error) {
      throw new BrowserError(`点击失败: ${(error as Error).message}`);
    } finally {
      await session.detach().catch(() => undefined);
    }
  }

  /** 拟人打字：逐字随机间隔 + 约 8% 长停顿 + 标点后多停。 */
  private async humanType(box: Locator, text: string, cfg: ChatPlatformConfig & typeof DEFAULT_PLATFORM): Promise<void> {
    for (const ch of text) {
      await box.pressSequentially(ch, { delay: randInt(cfg.typing_min_ms, cfg.typing_max_ms) });
      const r = Math.random();
      if (r < 0.08) await sleep(250 + Math.random() * 450);
      else if (",，。！？、；：.!?;:".includes(ch) && Math.random() < 0.5) await sleep(120 + Math.random() * 230);
      else if (r < 0.25) await sleep(Math.random() * 30);
    }
  }

  async send(text: string): Promise<void> {
    if (!text) throw new WebPilotError("INPUT", "发送内容不能为空");
    await this.assertNoCaptcha();
    await this.assertPageIdle();
    if (await this.page.evaluate(() => document.visibilityState === "hidden").catch(() => false)) {
      const state = await this.windowState();
      if (state === "minimized") {
        log(`  ⚠ 平台 ${this.config.key} 的窗口被最小化：Chrome 会降频，DOM 不会更新，这一轮多半等不到回答`);
      }
    }
    await this.captureBaseline(text);
    const usersBefore = this.baseline?.users ?? 0;
    // 钉住「发送前最后一个用户气泡」：发完它要么被新节点顶掉，要么自己的文字变了。
    // 虚拟化站点（删旧气泡、条数不变）只能靠这个判断有没有发出去。
    await this.page.evaluate((sels) => {
      const w = window as unknown as { __wpUserAnchor?: Element | null; __wpUserAnchorText?: string };
      let rows: Element[] = [];
      for (const sel of sels) rows = rows.concat(Array.from(document.querySelectorAll(sel)));
      const last = rows.at(-1) ?? null;
      w.__wpUserAnchor = last;
      w.__wpUserAnchorText = last?.textContent ?? "";
    }, selectorCandidates(this.config.user_selector));

    const cfg = this.cfg();
    await this.scrollToBottom();
    const box = await this.pickInput(15_000);
    await box.waitFor({ state: "visible", timeout: 15_000 }).catch(() => undefined);
    await inputGuard.run(async () => {
      if (cfg.fast_mode) {
        // 快速输入（老项目同款，给 mock/测试用）：不拟人、不点轨迹，直接 click + fill
        await this.page.bringToFront().catch(() => undefined);
        await box.click();
        await box.fill(text);
        const fastSend = selectorCandidates(this.config.send_selector);
        if (fastSend.length > 0) {
          const fastBtn = this.page.locator(fastSend[0]!).first();
          await this.waitSendEnabled(fastBtn, Math.min(20_000, cfg.answer_timeout_ms));
          await fastBtn.click();
        } else {
          await this.page.keyboard.press("Enter");
        }
        return;
      }
      await this.dismissOverlays(box);
      await this.humanClick(box);
      if (text.length > cfg.paste_threshold || text.includes("\n")) {
        log(`  输入：直接粘贴（${text.length} 字，超过 paste_threshold 或带换行）`);
        const fillAt = Date.now();
        await box.fill(text);
        log(`  粘贴完成 ${Date.now() - fillAt}ms`);
      } else {
        log(`  输入：逐字敲（${text.length} 字，每字 ${cfg.typing_min_ms}~${cfg.typing_max_ms}ms）`);
        await this.humanType(box, text, cfg);
      }
      const sendSelectors = selectorCandidates(this.config.send_selector);
      if (sendSelectors.length > 0) {
        const btn = await this.firstVisible(this.config.send_selector, 5_000);
        if (!btn) throw new SelectorError(`平台 ${this.config.key} 发送按钮未出现: ${JSON.stringify(this.config.send_selector)}`);
        await this.waitSendEnabled(btn, Math.min(20_000, cfg.answer_timeout_ms));
        await this.humanClick(btn);
      } else {
        await this.page.keyboard.press("Enter");
      }
    });
    await this.confirmSent(usersBefore, text);
  }

  /**
   * 点完发送之后必须看到新气泡：看不到就是没发出去。
   * 不校验的话，后面只能靠等待状态机干等到超时（真机踩过：静默失败 → 180s 后才报超时）。
   */
  /**
   * 把对话区滚到底。长对话时站点懒渲染/虚拟化，不滚到底新消息可能不挂 DOM，
   * 而且发送按钮和输入框也可能被旧内容顶出可视区。每轮发之前都做一次。
   */
  async scrollToBottom(): Promise<void> {
    await this.page.evaluate(() => {
      const scrollers: Element[] = [];
      for (const el of Array.from(document.querySelectorAll("*"))) {
        const node = el as HTMLElement;
        if (node.scrollHeight > node.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(node).overflowY)) {
          scrollers.push(node);
        }
      }
      for (const el of scrollers) (el as HTMLElement).scrollTop = (el as HTMLElement).scrollHeight;
      window.scrollTo(0, document.body.scrollHeight);
    }).catch(() => undefined);
  }

  /**
   * 等发送按钮变成可点。站点在收尾时会把 submit 按钮置 disabled，
   * 这时候点它**什么都不会发生而且不报错**（真机踩过：消息静默丢失）。
   */
  private async waitSendEnabled(btn: Locator, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const disabled = await btn.isDisabled().catch(() => false);
      const editable = await btn.isEditable().catch(() => true);
      if (!disabled && editable) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new WebPilotError(
      "SEND_FAILED",
      `平台 ${this.config.key} 发送按钮 ${timeoutMs}ms 内一直是 disabled（页面可能还在生成），这一轮没发。`,
    );
  }

  /**
   * 页面还在生成就别发（共用电脑时用户可能自己点了一次发送）。
   *
   * 判据只用平台自己的配置：回答气泡数 > 完成标记数，说明最后一条没收尾。
   * 没配 `done_selector` / `assistant_selector` 的平台就跳过——不猜。
   */
  private async assertPageIdle(): Promise<void> {
    const doneSelectors = selectorCandidates(this.config.done_selector ?? "");
    const assistantSelectors = selectorCandidates(this.config.assistant_selector ?? "");
    if (doneSelectors.length === 0 || assistantSelectors.length === 0) return;
    const counts = await this.page
      .evaluate(
        ({ assistant, done }) => ({
          assistants: Math.max(...assistant.map((sel) => document.querySelectorAll(sel).length), 0),
          dones: Math.max(...done.map((sel) => document.querySelectorAll(sel).length), 0),
        }),
        { assistant: assistantSelectors, done: doneSelectors },
      )
      .catch(() => null);
    if (!counts || counts.assistants <= counts.dones) return;
    throw new WebPilotError(
      "SEND_FAILED",
      `平台 ${this.config.key} 页面上还有一条回答没收尾（回答 ${counts.assistants} 条 / 完成标记 ${counts.dones} 个），` +
        "可能有人手动发过。这一轮没发。",
    );
  }

  /**
   * 页面可见性（诊断用）。窗口最小化/被别的窗口完全挡住时，Chrome 会把页面判成
   * 「被遮挡」：渲染和定时器一起降频，DOM 根本不更新——等待状态机只能干等到超时。
   * 真机踩过：窗口被最小化 → 180s 超时，报「见过生成=否 尾巴=""」。
   * 启动参数里的三个 --disable-*-throttling 能挡一部分，但窗口 minimized 时挡不全。
   */
  private async visibilityHint(): Promise<string> {
    const visible = await this.page.evaluate(() => document.visibilityState).catch(() => "取不到");
    if (visible !== "hidden") return `页面可见性=${visible}`;
    const state = await this.windowState();
    const why = state === "minimized"
      ? " ← 窗口最小化：Chrome 把页面判成被遮挡，渲染和定时器降频，DOM 不会更新"
      : "（页面在后台 tab：正常情况不影响，DOM 照常更新）";
    return `页面不可见，窗口状态=${state}${why}`;
  }

  /** 窗口状态（CDP）。只有页面不可见时才问一次，正常路径不付这个往返。 */
  private async windowState(): Promise<string> {
    try {
      const cdp = await this.page.context().newCDPSession(this.page);
      try {
        const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
        const { bounds } = (await cdp.send("Browser.getWindowBounds", { windowId })) as {
          bounds?: { windowState?: string };
        };
        return bounds?.windowState ?? "unknown";
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    } catch {
      return "取不到";
    }
  }

  private async confirmSent(usersBefore: number, text: string): Promise<void> {
    const selectors = selectorCandidates(this.config.user_selector);
    const probe = async (): Promise<{ count: number; replaced: boolean; grew: boolean }> =>
      await this.page.evaluate((sels) => {
        const w = window as unknown as { __wpUserAnchor?: Element | null; __wpUserAnchorText?: string };
        let rows: Element[] = [];
        for (const sel of sels) rows = rows.concat(Array.from(document.querySelectorAll(sel)));
        const last = rows.at(-1) ?? null;
        const anchor = w.__wpUserAnchor ?? null;
        return {
          count: rows.length,
          // 虚拟化站点会删旧气泡、条数不变：认「最后一个换了」或「锚点那一条的文字变了」
          replaced: anchor !== null && last !== anchor,
          grew: anchor === null ? true : (anchor.textContent || "") !== (w.__wpUserAnchorText ?? ""),
        };
      }, selectors);
    for (let i = 0; i < 30; i += 1) {
      const state = await probe();
      if (state.count > usersBefore || state.replaced || state.grew) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const now = await probe();
    throw new WebPilotError(
      "SEND_FAILED",
      `平台 ${this.config.key} 点了发送但页面上没出现新气泡（发送前 ${usersBefore} 条，现在 ${now.count} 条）。`
      + `这一轮没发出去，不发请求、不重试。尾巴：${JSON.stringify(text.slice(-80))}`,
    );
  }

  /**
   * 清空当前对话（压缩完换会话用）：点清空按钮 → 弹窗里点确认 → 等气泡归零。
   * **绝不 reload**：会重走 refresh token 轮换，旧 token 被复用 → 会话被撤 → 跳登录页。
   */
  async newConversation(): Promise<void> {
    const cfg = this.cfg();
    const bubbles = async (): Promise<number> =>
      this.page.evaluate((sels) => {
        let n = 0;
        for (const sel of sels) n += document.querySelectorAll(sel).length;
        return n;
      }, selectorCandidates(this.config.assistant_selector ?? this.config.message_selector));
    if ((await bubbles()) === 0) return; // 页面本来就空，不用点
    // 有的站点（商汤）点「发起新对话」直接换会话，**没有确认弹窗**；
    // 配了 clear_confirm_selector 才走「点清空 → 弹窗确认」两步。
    const dialogSelector = cfg.clear_confirm_selector;
    const dialog = dialogSelector ? this.page.locator(dialogSelector) : null;
    if (!dialog || !(await dialog.first().isVisible().catch(() => false))) {
      const clear = await this.firstVisible(cfg.clear_button_selector, 5_000);
      if (!clear) {
        throw new SelectorError(`平台 ${this.config.key} 找不到清空对话的按钮: ${JSON.stringify(cfg.clear_button_selector)}`);
      }
      if (await clear.isDisabled().catch(() => false)) {
        throw new BrowserError(`平台 ${this.config.key} 清空按钮是 disabled：页面可能还在生成`);
      }
      await clear.click({ timeout: 15_000 });
      if (dialog) await dialog.first().waitFor({ state: "visible", timeout: 10_000 });
    }
    if (dialog) {
      const confirmText = cfg.clear_confirm_text ?? "清空";
      const confirm = dialog.locator("button").filter({ hasText: new RegExp(`^${confirmText}$`) }).last();
      await confirm.click({ timeout: 10_000 });
    }
    for (let i = 0; i < 24; i += 1) {
      if ((await bubbles()) === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new BrowserError(`清空会话失败：页面上还剩 ${await bubbles()} 条回答`);
  }

  /**
   * 切换选型维度（深度思考/联网/搜索范围）。照搬老项目 `AsyncDriver.set_options`：
   *
   * - `single`：点开 `selector`，再点 `item_selector`（里面 `{value}` 替换）；
   * - `toggle`：读 class 里有没有 `selected`，与目标比对，点完复查，最多点 3 次；
   * - 控件不在页面（如会话页没有搜索范围下拉）→ 跳过（默认值安全）；
   * - 目标「开」但开关没渲染 → 明确报错，不静默当已开。
   */
  async setOptions(options: Record<string, string> | undefined): Promise<void> {
    if (!options || Object.keys(options).length === 0) return;
    const all = this.cfg().options ?? {};
    for (const [name, value] of Object.entries(options)) {
      const cfg = all[name];
      if (!cfg) throw new SelectorError(`平台 ${this.config.key} 没有选型「${name}」的配置`);
      if ((cfg.type ?? "toggle") === "single") {
        const openSelector = cfg.selector ?? "";
        const itemTemplate = cfg.item_selector ?? "";
        if (!openSelector || !itemTemplate) {
          throw new SelectorError(`平台 ${this.config.key} 选型「${name}」缺 selector/item_selector`);
        }
        const open = this.page.locator(openSelector);
        if ((await open.count()) === 0) continue; // 控件不在当前页面：默认值安全，不重设
        const current = ((await open.first().innerText().catch(() => "")) || "").trim();
        if (current && current === String(value).trim()) continue; // 幂等：已经是目标值
        await this.humanClick(open.first());
        await this.page.waitForTimeout(500);
        const item = this.page.locator(itemTemplate.replace("{value}", String(value))).first();
        if ((await item.count()) === 0) {
          throw new SelectorError(`平台 ${this.config.key} 选型「${name}」找不到值「${value}」`);
        }
        await this.humanClick(item);
        await this.page.waitForTimeout(500);
        continue;
      }
      // toggle：没配 selector = 该开关不维护，跳过
      const selector = cfg.selector ?? "";
      if (!selector) continue;
      const targetOn = String(value) === "开";
      const locator = this.page.locator(selector).first();
      if ((await locator.count()) === 0) {
        if (!targetOn) continue; // 目标「关」+ 没渲染 = 已经是关/无此控制
        throw new SelectorError(`平台 ${this.config.key} 选项「${name}」开关没出现: ${selector}`);
      }
      const isOn = async (): Promise<boolean> => {
        const className = await locator.evaluate((el) => (el.className || "").toString()).catch(() => "");
        return /selected/i.test(className);
      };
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if ((await isOn()) === targetOn) break;
        await this.humanClick(locator);
        await this.page.waitForTimeout(400);
        if (attempt === 2 && (await isOn()) !== targetOn) {
          throw new BrowserError(`平台 ${this.config.key} 选项「${name}」点了 3 次也没切到「${value}」`);
        }
      }
    }
  }

  /**
   * 点开当前页所有未展开的联网搜索提示条（toggle）：展开后来源面板才在 DOM 里。
   * 已展开的不重复点（再点 = 收起）。照搬老项目 `_expand_all_websearch`。
   */
  async expandWebsearch(): Promise<number> {
    const selector = this.cfg().websearch_bar_selector ?? "";
    if (!selector) return 0;
    const clicked = await this.page.evaluate(({ sel, bar }) => {
      const visible = Array.from(document.querySelectorAll(sel)).filter((el) => (el as HTMLElement).offsetParent !== null);
      const collapsed = visible.filter((el) => !el.parentElement?.querySelector(bar));
      collapsed.slice(0, 20).forEach((el) => (el as HTMLElement).click());
      return collapsed.length;
    }, { sel: selector, bar: DEFAULT_WEBSEARCH_BAR });
    if (clicked > 0) await this.page.waitForTimeout(2_500); // 来源面板渲染过渡
    return clicked;
  }

  /**
   * 读当前页已展开的联网来源（每个展开容器一段原文，最多 4000 字）。
   * 没展开/没搜索 → 空列表（不静默造数据）。照搬老项目 `_read_websearch_sources`。
   */
  async readWebsearchSources(): Promise<string[]> {
    const selector = this.cfg().websearch_content_selector ?? "";
    if (!selector) return [];
    return await this.page.evaluate((sel) => {
      const out: string[] = [];
      document.querySelectorAll(sel).forEach((el) => {
        if (!(el as HTMLElement).offsetParent) return;
        const text = (((el as HTMLElement).innerText) || "").trim();
        if (text) out.push(text.slice(0, 4000));
      });
      return out;
    }, selector);
  }

  private async captureBaseline(prompt: string): Promise<void> {
    const scan = await this.assistantScan(true);
    const users = await this.userRowCount();
    // 在页面里钉住「当前最后一个回答节点」：下一轮只要不是这个节点，就是新回答。
    // 不看页面条数、不看文字内容——虚拟化会让条数不变，模型也可能连着两次回同样的话。
    const pinned = await this.page.evaluate((selectors) => {
      const w = window as unknown as { __wpBaselineNode?: Element | null };
      const visible = (el: Element): boolean => {
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && (el as HTMLElement).offsetParent !== null;
      };
      for (const selector of selectors) {
        const nodes = Array.from(document.querySelectorAll(selector)).filter(visible);
        if (nodes.length > 0) {
          w.__wpBaselineNode = nodes[nodes.length - 1]!;
          return true;
        }
      }
      w.__wpBaselineNode = null;
      return false;
    }, selectorCandidates(this.config.assistant_selector ?? this.config.message_selector));
    this.baseline = {
      count: scan.count,
      last: scan.texts.at(-1) ?? "",
      prompt,
      users,
      stamp: scan.stamp,
      pinned: Boolean(pinned),
    };
  }

  /**
   * 页面上已有内容的 token 估算。**只在会话池为空时当一次种子用**（下限），
   * 之后一律用会话池里的流水累计——DOM 会丢消息，不能每轮都信它。
   */
  async conversationTokens(): Promise<number> {
    const userSelectors = selectorCandidates(this.config.user_selector);
    const answerSelectors = selectorCandidates(this.config.assistant_selector ?? this.config.message_selector);
    const texts = await this.page.evaluate(({ userSelectors, answerSelectors }) => {
      const out: string[] = [];
      for (const sel of [...userSelectors, ...answerSelectors]) {
        for (const el of Array.from(document.querySelectorAll(sel))) out.push((el as HTMLElement).innerText || "");
      }
      return out;
    }, { userSelectors, answerSelectors });
    return estimateTokens(texts.join("\n"));
  }

  /** 当前页面上的用户消息条数（无 user_selector 时返回 0）。 */
  private async userRowCount(): Promise<number> {
    const selectors = selectorCandidates(this.config.user_selector);
    if (selectors.length === 0) return 0;
    return this.page.evaluate((selectors) => {
      let n = 0;
      for (const sel of selectors) n += document.querySelectorAll(sel).length;
      return n;
    }, selectors);
  }

  /**
   * 事件驱动的等待：DOM 有变化立刻醒，安静到超时也醒。
   * MutationObserver 在页面里只装一次（waiter 集合），不再从 Node 每 80ms 轮询整段文本。
   */
  private async waitForDomEvent(waitMs: number): Promise<void> {
    await this.page.evaluate((ms) => {
      const w = window as unknown as { __wpDom?: { waiters: Set<() => void> } };
      if (!w.__wpDom) {
        const waiters = new Set<() => void>();
        const observer = new MutationObserver(() => {
          for (const fn of [...waiters]) fn();
        });
        observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
        w.__wpDom = { waiters };
      }
      const waiters = w.__wpDom.waiters;
      return new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          waiters.delete(finish);
          resolve();
        };
        timer = setTimeout(finish, ms);
        waiters.add(finish);
      });
    }, waitMs);
  }

  /**
   * 半截内容保险：markdown 围栏不成对 = 抓到的回答是截断的（站点虚拟化/折叠/超长裁剪）。
   * 宁可明确报错，也不把半截代码块当答案返回——那会让工具调用凭空消失。
   */
  /**
   * 站点把 bash 块里的内层围栏当成了块边界：模型用 heredoc 写 markdown 文档时，
   * 文档里的 ```css / ```go 会把一个大 bash 块切成几段，命令就残了。
   *
   * 这里只在**确定**的情况下接回去：bash 块里有未闭合的 heredoc 分隔符，
   * 说明命令还没写完，后面的内容本来就属于它。其他情况一个字不动。
   */
  static mergeUnterminatedHeredoc(answer: string): string {
    const lines = answer.split("\n");
    const fenceAt: Array<{ index: number; len: number; lang: string }> = [];
    lines.forEach((line, index) => {
      const match = /^[ \t]*(`{3,})[ \t]*([A-Za-z0-9_+.#-]*)[ \t]*$/.exec(line);
      if (match) fenceAt.push({ index, len: match[1]!.length, lang: (match[2] ?? "").toLowerCase() });
    });
    for (let i = 0; i < fenceAt.length; i += 1) {
      const open = fenceAt[i]!;
      if (open.lang !== "bash") continue;
      let close = -1;
      for (let j = i + 1; j < fenceAt.length; j += 1) {
        const candidate = fenceAt[j]!;
        // 真正的收尾围栏不带语言标记（markdown 的规矩）；```css 这种是正文里的内层围栏
        if (candidate.lang === "" && candidate.len >= open.len) { close = j; break; }
      }
      if (close < 0) return answer;
      const body = lines.slice(open.index + 1, fenceAt[close]!.index).join("\n");
      // heredoc 按出现顺序配对：一条命令里可能连着写好几个文件（<<'EOF' … EOF ×N）。
      // 站点的 markdown 会把弯引号替换掉，所以 ‘EOF’ 这种也要认。
      const pending: string[] = [];
      for (const line of body.split("\n")) {
        if (pending.length > 0) {
          if (line.trim() === pending[pending.length - 1]) pending.pop();
          continue;
        }
        const match = /<<-?\s*['"‘’]?([A-Za-z_][A-Za-z0-9_]*)['"‘’]?/.exec(line);
        if (match) pending.push(match[1]!);
      }
      if (pending.length === 0) return answer;
      // 没闭合：后面的内容全部属于这条命令
      const rest = lines.slice(fenceAt[close]!.index + 1).join("\n").trim();
      if (rest === "") return answer;
      // 站点把没有正文的尾巴也渲染成空代码块（```plaintext + ```），
      // 那是渲染残留，接回命令里会变成一条不存在的命令。从尾部一路去掉空行和围栏。
      const tail: string[] = (body + "\n" + rest).split("\n");
      while (tail.length > 0 && (tail[tail.length - 1]!.trim() === "" || /^[ \t]*`{3,}[ \t]*[A-Za-z0-9_+.#-]*[ \t]*$/.test(tail[tail.length - 1]!))) {
        tail.pop();
      }
      const fence = "`".repeat(Math.max(open.len, 4));
      const merged = [...lines.slice(0, open.index + 1), ...tail, fence];
      return merged.join("\n");
    }
    return answer;
  }

  /**
   * 围栏不成对只是「可能不完整」的信号，**不当错误**。
   * 站点的 markdown 渲染器会按自己的规矩切块（模型写嵌套围栏时尤其明显），
   * 我们拿到的就是切碎的样子。这时候该做的是把拿到的内容交出去，
   * 模型看到执行结果自己会纠正——自愈在模型那边，不在网关里拦。
   * 返回一句警告文本（没问题返回 null），调用方记日志即可。
   */
  static incompleteFenceWarning(answer: string, platform: string): string | null {
    // 按围栏长度配对：闭合围栏不能短于开启围栏（markdown 的规矩）。
    // 只数「有几行以 ``` 开头」会被代码正文里的围栏带偏——模型用 heredoc 写 markdown
    // 文档时，正文里本来就有成对的 ```css / ```go。
    let openLen = 0;
    let openAt = 0;
    const lines = answer.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const match = /^[ \t]*(`{3,})[ \t]*[A-Za-z0-9_+.#-]*[ \t]*$/.exec(lines[i] ?? "");
      if (!match) continue;
      const len = match[1]!.length;
      if (openLen === 0) {
        openLen = len;
        openAt = i + 1;
      } else if (len >= openLen) {
        openLen = 0;
      }
    }
    if (openLen === 0) return null;
    const tail = answer.slice(-160).replace(/\n/g, "⏎");
    return `平台 ${platform} 的回答围栏不成对（第 ${openAt} 行开的代码块没有收尾），照常返回，可能是半截。尾巴：${tail}`;
  }

  private normalizeAnswer(text: string, anchorNormalize: boolean): string {
    // 只去首尾空白。工具块是 JSON / 代码：行内缩进、() 都是内容，折叠空白会把 \n 后的
    // 4 空格缩进压成 1 个，删空括号会把 heart.render() 变成 heart.render，模型照错代码跑。
    void anchorNormalize;
    return text.trim();
  }

  private async assistantTexts(): Promise<string[]> {
    return (await this.assistantScan(false)).texts;
  }

  /**
   * 思考区原文。老项目口径：思考区并入输出 token（它是输出的一部分，不单列字段）。
   * 没配 `thinking_selectors` 的平台返回空串——选择器不猜。
   */
  async thinkingText(): Promise<string> {
    const thinking = selectorCandidates(this.config.thinking_selectors ?? []);
    if (thinking.length === 0) return "";
    const answers = selectorCandidates(this.config.assistant_selector ?? this.config.message_selector);
    return await this.page.evaluate(({ answers, thinking }) => {
      const pick = (list: string[]): Element[] => {
        for (const sel of list) {
          try {
            const found = Array.from(document.querySelectorAll(sel));
            if (found.length > 0) return found;
          } catch {
            continue;
          }
        }
        return [];
      };
      const nodes = pick(answers);
      const last = nodes[nodes.length - 1];
      if (!last) return "";
      const parts: string[] = [];
      for (const sel of thinking) {
        for (const el of Array.from(last.querySelectorAll(sel))) {
          const text = ((el as HTMLElement).innerText || el.textContent || "").trim();
          if (text) parts.push(text);
        }
      }
      return parts.join("\n");
    }, { answers, thinking });
  }

  /**
   * 读回答区。`lastOnly=true` 时只序列化最后一个气泡并附带总数——
   * 等待回答的循环每醒一次都要调，长回答下没必要把前面所有气泡重算一遍。
   */
  private async assistantScan(
    lastOnly: boolean,
  ): Promise<{ count: number; texts: string[]; stamp: string; sameNode: boolean }> {
    const selectors = selectorCandidates(this.config.assistant_selector ?? this.config.message_selector);
    const exclude = this.cfg().exclude_selectors;
    // 站点只有最后一个是回答（老项目 last_message_only）：不管调用方要什么，只序列化最后一个。
    const onlyLast = lastOnly || this.config.last_message_only === true;
    const scanned = await this.page.evaluate(({ selectors, exclude, lastOnly }) => {
      const visible = (el: Element): boolean => {
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && (el as HTMLElement).offsetParent !== null;
      };
      const isExcluded = (el: Element): boolean => exclude.some((sel) => {
        try { return el.matches(sel); } catch { return false; }
      });
      const blockTags = new Set(["DIV", "P", "LI", "SECTION", "ARTICLE", "H1", "H2", "H3", "H4", "H5", "H6", "TR"]);
      /** 代码正文节点：CodeMirror 的 .cm-content、或 pre。 */
      const findCodeBody = (el: Element): Element | null => {
        if (el.matches(".cm-content")) return el;
        const cm = el.querySelector(".cm-content");
        if (cm) return cm;
        if (el.matches("pre")) return el;
        return el.querySelector("pre");
      };
      /**
       * 把一个元素当成代码块来序列化；不是代码块返回 null。
       * 判据是结构性的：元素除代码正文外几乎没有别的文字（最多语言标签几个字符），
       * 正文外的长文本说明这是“正文里夹代码”，交给常规遍历。
       */
      const codeBlockOf = (el: Element): { lang: string; text: string } | null => {
        const body = findCodeBody(el);
        if (!body) return null;
        // 正文外只能有语言标签这种短叶子文字；夹着散文（哪怕只有一行）说明外层是正文容器。
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (body.contains(node)) continue;
          const value = (node.textContent || "").trim();
          if (!value) continue;
          const parent = node.parentElement;
          const isLabel = value.length <= 16 && /^[A-Za-z0-9+#._-]+$/.test(value) && (parent?.children.length ?? 0) === 0;
          if (isLabel) continue;
          if (value.length > 0) return null;
        }
        // CodeMirror 会**虚拟化**：只把视口附近的行渲染进 DOM（真机实测 13.8k 字符的代码
        // 只渲染出 2.9k）。所以代码正文要从编辑器自己的文档里取，不能读渲染出来的行。
        const editorDoc = (body as unknown as {
          cmTile?: { view?: { state?: { doc?: { toString?: () => string } } } };
        }).cmTile?.view?.state?.doc?.toString?.();
        const text = body.matches(".cm-content")
          ? (typeof editorDoc === "string"
            ? editorDoc.replace(/\u200b/g, "").replace(/\n+$/, "")
            : Array.from(body.querySelectorAll(".cm-line")).map((l) => (l.textContent || "").replace(/\u200b/g, "")).join("\n"))
          : (((body as HTMLElement).innerText || body.textContent || "").replace(/\u200b/g, "")).replace(/\n+$/, "");
        let lang = "";
        for (const node of Array.from(el.querySelectorAll("*"))) {
          if (node === body || body.contains(node) || node.contains(body)) continue;
          const label = (node.textContent || "").trim();
          if (label && label.length <= 16 && /^[A-Za-z0-9+#._-]+$/.test(label) && node.children.length === 0) {
            lang = label.toLowerCase();
            break;
          }
        }
        return { lang, text };
      };
      const serialize = (root: Element): string => {
        const walk = (node: Node): string => {
          if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
          if (node.nodeType !== Node.ELEMENT_NODE) return "";
          const el = node as Element;
          if (isExcluded(el)) return "";
          const tag = el.tagName;
          if (tag === "SCRIPT" || tag === "STYLE") return "";
          if (tag === "BR") return "\n";
          // 代码块单独立区：保留为 markdown 围栏，纯文字与代码块可区分，也避免代码里的
          // 示例文本被误当成工具块。编辑器类代码块（CodeMirror）要把行号栏、语言标签栏、
          // 复制按钮全部丢掉，否则抓回来的“代码”是带行号的假代码。
          if (tag !== "CODE") {
            const block = codeBlockOf(el);
            if (block) {
              // 正文自带围栏（模型用 heredoc 写 markdown 文档时很常见）就把外层围栏加长，
              // 否则重建出来的 markdown 结构是坏的，围栏计数也会错。
              const fence = block.text.includes("```") ? "````" : "```";
              return fence + block.lang + "\n" + block.text + "\n" + fence + "\n";
            }
          }
          if (tag === "CODE") {
            const code = ((el as HTMLElement).innerText || el.textContent || "").trim();
            return code.includes("`") ? code : "`" + code + "`";
          }
          // 列表：必须自己还原（CSS ::marker 取不到）
          if (tag === "UL" || tag === "OL") return listToMd(el, tag === "OL");
          // 标题：h2 → "## "
          if (/^H[1-6]$/.test(tag)) {
            const text = Array.from(el.childNodes).map(walk).join("").trim().replace(/\s+/g, " ");
            return text === "" ? "" : "#".repeat(Number(tag[1])) + " " + text + "\n\n";
          }
          let out = "";
          for (const child of Array.from(el.childNodes)) out += walk(child);
          // 段落之间要空行：markdown 里只有一个换行还是同一段
          if (tag === "P") {
            out = out.replace(/[ \t]+\n/g, "\n").trim();
            return out === "" ? "" : out + "\n\n";
          }
          if (blockTags.has(tag)) {
            out = out.replace(/[ \t]+\n/g, "\n");
            if (out && !out.endsWith("\n")) out += "\n";
          }
          return out;
        };
      /**
       * 列表还原成 markdown。站点的圆点/序号是 CSS `::marker` 画的，`innerText` 取不到——
       * 真机踩过：模型写的分点全丢，客户端当一段普通文字渲染，看着就是“一大堆不分点”。
       * 嵌套列表靠缩进两格表示。
       */
      const listToMd = (el: Element, ordered: boolean): string => {
        let index = 1;
        const lines: string[] = [];
        for (const child of Array.from(el.children)) {
          if (child.tagName !== "LI") continue;
          const marker = ordered ? `${index++}. ` : "- ";
          const body = walk(child).trim().replace(/\n{2,}/g, "\n");
          const parts = body.split("\n");
          lines.push(marker + (parts[0] ?? ""));
          for (const rest of parts.slice(1)) if (rest.trim() !== "") lines.push("  " + rest);
        }
        return lines.length > 0 ? lines.join("\n") + "\n\n" : "";
      };
        return walk(root).replace(/\n{3,}/g, "\n\n").trim();
      };
      const w = window as unknown as { __wpBaselineNode?: Element | null };
      for (const selector of selectors) {
        const nodes = Array.from(document.querySelectorAll(selector)).filter(visible);
        if (nodes.length === 0) continue;
        const last = nodes[nodes.length - 1]!;
        const picked = lastOnly ? [last] : nodes;
        // 站点会虚拟化：加一条新的同时删一条旧的，数量不变；回答文字还可能和上一条一模一样
        // （比如连着问两次、模型两次都回“收到”）。所以除了数量，还要看**是不是同一个节点**，
        // 以及气泡自带的时间戳。
        const stamp = (last.querySelector("time")?.textContent || "").trim();
        return {
          count: nodes.length,
          texts: picked.map(serialize),
          stamp,
          sameNode: w.__wpBaselineNode ? last === w.__wpBaselineNode : false,
        };
      }
      return { count: 0, texts: [] as string[], stamp: "", sameNode: false };
    }, { selectors, exclude, lastOnly: onlyLast });
    return {
      count: scanned.count,
      texts: scanned.texts.map((text) => text.trim()),
      stamp: scanned.stamp,
      sameNode: scanned.sameNode,
    };
  }

  /** 有没有验证码：返回命中的特征（没有返回 null）。 */
  private async captchaHit(): Promise<string | null> {
    const cfg = this.cfg();
    const css = cfg.captcha_css;
    if (css.length > 0) {
      const visible = await this.page.evaluate((selectors) => {
        return selectors.some((selector) => Array.from(document.querySelectorAll(selector)).some((el) => {
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && (el as HTMLElement).offsetParent !== null;
        }));
      }, css);
      if (visible) return "CSS 命中的验证码元素";
    }
    const body = await this.page.evaluate(() => document.body?.innerText ?? "");
    return cfg.captcha_texts.find((text) => body.includes(text)) ?? null;
  }

  /**
   * 验证码：默认检测到就抛（不静默继续）。
   * 配了 `captcha_wait_s` 就等人工处理完再继续——有头模式下人把窗口弄出来过验证码，
   * 过完这里自动接着跑，不用整轮重来。等超时仍然明确报错。
   */
  private async assertNoCaptcha(): Promise<void> {
    const hit = await this.captchaHit();
    if (!hit) return;
    const waitS = this.cfg().captcha_wait_s;
    if (waitS <= 0) throw new CaptchaError(`平台 ${this.config.key} 出现安全验证：${hit}`);
    log(`[captcha] ${this.config.key} 出现安全验证（${hit}），等人工处理最多 ${waitS}s`);
    const deadline = Date.now() + waitS * 1000;
    while (Date.now() < deadline) {
      await sleep(2_000);
      if (!(await this.captchaHit())) {
        log(`[captcha] ${this.config.key} 验证码已消失，继续`);
        return;
      }
    }
    throw new CaptchaError(`平台 ${this.config.key} 验证码人工处理超时（等了 ${waitS}s）：${hit}`);
  }


  /** 等待登录态/未登录态任一可见；超时不抛，交给 checkLoggedIn 明确判定。 */
  async waitLoginState(timeoutMs = 10_000): Promise<void> {
    const cfg = this.cfg();
    const ins = selectorCandidates(this.config.logged_in_selector);
    const outs = selectorCandidates(this.config.logged_out_selector);
    if (ins.length === 0 && outs.length === 0) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.firstVisible(this.config.logged_in_selector)) return;
      if (await this.firstVisible(this.config.logged_out_selector)) return;
      await sleep(100);
    }
  }

  /** 按平台配置明确判断登录态；两个选择器都没配时抛 SelectorError。 */
  async checkLoggedIn(): Promise<boolean> {
    const cfg = this.cfg();
    if (cfg.login_free) return true;
    const ins = selectorCandidates(this.config.logged_in_selector);
    const outs = selectorCandidates(this.config.logged_out_selector);
    if (ins.length > 0) return (await this.firstVisible(this.config.logged_in_selector)) !== null;
    if (outs.length > 0) return (await this.firstVisible(this.config.logged_out_selector)) === null;
    throw new SelectorError(`平台 ${this.config.key} 没配任何登录态选择器，无法判断是否掉登录`);
  }

  /** 有登录态配置才检查（没配则跳过）；掉登录明确抛 LoginExpiredError。 */
  async ensureLoggedIn(): Promise<void> {
    const cfg = this.cfg();
    if (cfg.login_free) return;
    const configured = selectorCandidates(this.config.logged_in_selector).length > 0
      || selectorCandidates(this.config.logged_out_selector).length > 0;
    if (!configured) return;
    await this.waitLoginState();
    if (!(await this.checkLoggedIn())) {
      throw new LoginExpiredError(`平台 ${this.config.key} 登录态已失效`);
    }
  }

  private async inputAreaChipTexts(chipSelector: string): Promise<string[]> {
    return await this.page.evaluate((sel) => {
      const cards = Array.from(document.querySelectorAll(sel)).filter((e) => (e as HTMLElement).offsetParent !== null);
      if (cards.length === 0) return [];
      const boxes = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'))
        .filter((e) => (e as HTMLElement).offsetParent !== null);
      const box = boxes[0];
      if (!box) return cards.map((e) => ((e as HTMLElement).innerText || "").trim().replace(/\s+/g, " "));
      const inInputArea = (card: Element): boolean => {
        let el: Element | null = box;
        for (let d = 0; d < 8 && el; d += 1) {
          if (el.contains(card)) return true;
          el = el.parentElement;
        }
        return false;
      };
      return cards.filter(inInputArea).map((e) => ((e as HTMLElement).innerText || "").trim().replace(/\s+/g, " "));
    }, chipSelector);
  }

  async clearPendingUploads(): Promise<void> {
    const cfg = this.cfg();
    const clicked = await this.page.evaluate(({ chipSel, closeSel }) => {
      const boxes = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'))
        .filter((e) => (e as HTMLElement).offsetParent !== null);
      const box = boxes[0];
      if (!box) return 0;
      const inInputArea = (card: Element): boolean => {
        let el: Element | null = box;
        for (let d = 0; d < 8 && el; d += 1) {
          if (el.contains(card)) return true;
          el = el.parentElement;
        }
        return false;
      };
      let n = 0;
      for (const card of Array.from(document.querySelectorAll(chipSel)).filter((e) => (e as HTMLElement).offsetParent !== null && inInputArea(e))) {
        const close = card.querySelector(closeSel);
        if (close) {
          close.dispatchEvent(new MouseEvent("click", { bubbles: true }));
          n += 1;
        }
      }
      return n;
    }, { chipSel: cfg.upload_chip_selector, closeSel: cfg.upload_close_selector });
    if (clicked > 0) {
      await sleep(600);
      const left = await this.inputAreaChipTexts(cfg.upload_chip_selector);
      if (left.length > 0) {
        throw new UploadError(`平台 ${this.config.key} 上传前未能清干净输入区旧附件（仍剩 ${JSON.stringify(left)}），拒绝继续上传`);
      }
    }
  }

  /**
   * 选上传落点：配了 `upload.box_selector` 就按它选（图片口用 `image_box_index` 下标，
   * 双入口平台靠这个分口）；没配就按输入框往上找容器（老项目同款）。
   * 菜单两段式入口（点触发器 → 点对应项）在这里先点开。
   */
  private async ensureUploadEntry(kind: UploadKind): Promise<void> {
    const upload = this.cfg().upload;
    const trigger = upload?.menu_selector;
    const item = kind === "image" ? upload?.menu_image : upload?.menu_doc;
    if (!trigger || !item) return;
    const triggerLoc = this.page.locator(selectorCandidates(trigger).join(", ")).first();
    if ((await triggerLoc.count()) === 0) return;
    await this.humanClick(triggerLoc);
    await sleep(400);
    const itemLoc = this.page.locator(selectorCandidates(item).join(", ")).first();
    if ((await itemLoc.count()) === 0) {
      throw new SelectorError(`平台 ${this.config.key} 上传菜单里没有 ${kind === "image" ? "图片" : "文档"} 那一项: ${JSON.stringify(item)}`);
    }
    await this.humanClick(itemLoc);
    await sleep(400);
  }

  private async dropFiles(files: UploadPayload[], kind: UploadKind = "doc"): Promise<void> {
    const upload = this.cfg().upload;
    const boxSelector = upload?.box_selector ? selectorCandidates(upload.box_selector).join(", ") : "";
    const boxIndex = kind === "image" ? (upload?.image_box_index ?? 0) : 0;
    const payload = files.map((file) => ({
      name: file.name,
      mime: file.mimeType ?? "application/octet-stream",
      b64: file.buffer.toString("base64"),
    }));
    const result = await this.page.evaluate(async ({ items, boxSel, index }: { items: typeof payload; boxSel: string; index: number }) => {
      const visible = (el: Element): boolean => (el as HTMLElement).offsetParent !== null;
      let box: Element | null = null;
      if (boxSel) {
        const nodes = Array.from(document.querySelectorAll(boxSel)).filter(visible);
        if (nodes.length > 0) box = nodes[Math.min(index, nodes.length - 1)]!;
      }
      const ce = document.querySelector('textarea, [contenteditable="true"], [role="textbox"]');
      if (!box && !ce) return "no-input";
      if (!box) {
        box = ce!.closest("form")
          || document.getElementById("composer")
          || ce!.closest('div[class*="rounded"]')
          || (ce!.parentElement && ce!.parentElement.parentElement && ce!.parentElement.parentElement.parentElement);
      }
      if (!box) return "no-dropzone";
      const dt = new DataTransfer();
      for (const item of items) {
        const bin = atob(item.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], item.name, { type: item.mime }));
      }
      const opts = { bubbles: true, cancelable: true, dataTransfer: dt };
      box.dispatchEvent(new DragEvent("dragenter", opts));
      box.dispatchEvent(new DragEvent("dragover", opts));
      box.dispatchEvent(new DragEvent("drop", opts));
      return "dropped:" + items.map((item) => item.name).join(",");
    }, { items: payload, boxSel: boxSelector, index: boxIndex });
    if (!String(result).startsWith("dropped:")) {
      throw new UploadError(`平台 ${this.config.key} 拖拽未落地: ${JSON.stringify(result)}（无输入容器/无落点）`);
    }
  }

  private async waitUploadReady(names: string[], preExisting: Set<string>): Promise<void> {
    const cfg = this.cfg();
    const stem = (name: string): string => (name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name);
    const stems = names.map(stem);
    const hasAny = await this.page.evaluate((sel) => Boolean(document.querySelector(sel)), cfg.upload_chip_selector);
    if (!hasAny) return;
    const deadline = Date.now() + 60_000;
    let lastFresh: string[] = [];
    while (Date.now() < deadline) {
      const fresh = (await this.inputAreaChipTexts(cfg.upload_chip_selector)).filter((text) => !preExisting.has(text));
      lastFresh = fresh;
      const busy = fresh.some((text) => cfg.upload_busy_markers.some((marker) => text.includes(marker)));
      const named = stems.every((stemValue) => fresh.some((text) => text.includes(stemValue)));
      if ((named && !busy) || (fresh.length >= names.length && !busy)) return;
      await this.waitForDomEvent(500);
    }
    throw new UploadError(
      `平台 ${this.config.key} 文件 ${JSON.stringify(names)} 未进入可发送状态（等待超时；最后新卡文本：${JSON.stringify(lastFresh)}）`,
    );
  }

  /**
   * 上传（文档口 / 图片口）。校验先走 `src/upload.ts`（唯一拦截口），
   * 再清旧附件 → 快照 → 拖拽 → 等完成态。失败明确抛 `UploadError`，不静默回退弹窗。
   */
  /**
   * 选上传路径（老项目 `_choose_upload_target`）：静态 file input 优先（`setInputFiles` 最稳），
   * 没有才走拖拽落点。双 input 并存时按 `accept` 选口（文档口 / 图片口）。
   */
  private async chooseUploadTarget(kind: UploadKind): Promise<
    { mode: "static"; locator: Locator } | { mode: "chooser" } | { mode: "drop" }
  > {
    const staticInputs = this.page.locator('input[type="file"]');
    const count = await staticInputs.count();
    if (count > 0) return { mode: "static", locator: await this.pickStaticInput(staticInputs, count, kind) };
    // 菜单两段式（千问式）：点触发器 → 点对应项 → input 挂载后再按 accept 选口
    const upload = this.cfg().upload;
    if (upload?.menu_selector) {
      await this.ensureUploadEntry(kind);
      const fresh = this.page.locator('input[type="file"]');
      const freshCount = await fresh.count();
      if (freshCount > 0) return { mode: "static", locator: await this.pickStaticInput(fresh, freshCount, kind) };
    }
    // file chooser 模式（商汤式）：file input 是点击后动态创建的，探测时看不到。
    // 必须真实 click()（JS dispatchEvent 不被 React 接收，老项目实测 no-chooser）。
    if (upload?.box_selector) return { mode: "chooser" };
    return { mode: "drop" };
  }

  /**
   * file chooser 模式：点上传框 → 接住系统文件选择 → setFiles。
   * 双入口平台（商汤）按 `upload.image_box_index` 选口：0=文档 1=图片。
   */
  private async uploadViaChooser(payloads: UploadPayload[], kind: UploadKind): Promise<void> {
    const upload = this.cfg().upload;
    const selector = selectorCandidates(upload?.box_selector ?? "").join(", ");
    if (!selector) throw new UploadError(`平台 ${this.config.key} 没配 upload.box_selector，用不了 file chooser 模式`);
    const boxes = this.page.locator(selector);
    const count = await boxes.count();
    if (count === 0) throw new UploadError(`平台 ${this.config.key} 上传框未出现: ${selector}`);
    const index = kind === "image" ? (upload?.image_box_index ?? 0) : 0;
    if (index >= count) {
      throw new UploadError(`平台 ${this.config.key} ${kind === "image" ? "图片口" : "文档口"}下标 ${index} 超出上传框数量 ${count}`);
    }
    const box = boxes.nth(index);
    let chooser;
    try {
      [chooser] = await Promise.all([
        this.page.waitForEvent("filechooser", { timeout: 10_000 }),
        box.click({ timeout: 8_000 }),
      ]);
    } catch (error) {
      throw new UploadError(
        `平台 ${this.config.key} 点了上传框但没弹出文件选择（${(error as Error).message.slice(0, 120)}）`,
      );
    }
    await chooser.setFiles(
      payloads.map((file) => ({
        name: file.name,
        mimeType: file.mimeType ?? "application/octet-stream",
        buffer: file.buffer,
      })),
    );
  }

  /**
   * 在静态 file inputs 里按 kind 的 accept 后缀归属选口（双口并存时）。
   * doc 优先含 .txt/.pdf/.docx 者，image 优先纯图片后缀者；判不出取第一个。
   * 只看 accept 字符串，不点不猜。
   */
  private async pickStaticInput(inputs: Locator, count: number, kind: UploadKind): Promise<Locator> {
    if (count <= 1) return inputs.first();
    const accepts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      accepts.push((await inputs.nth(i).getAttribute("accept").catch(() => "")) ?? "");
    }
    const imgOnly = [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg"];
    const docMark = [".pdf", ".docx", ".txt", ".md"];
    for (let i = 0; i < count; i += 1) {
      const accept = (accepts[i] ?? "").toLowerCase();
      if (kind === "image" && imgOnly.some((s) => accept.includes(s)) && !docMark.some((s) => accept.includes(s))) {
        return inputs.nth(i);
      }
      if (kind === "doc" && docMark.some((s) => accept.includes(s))) return inputs.nth(i);
    }
    return inputs.first();
  }

  async uploadPayloads(payloads: UploadPayload[], kind: UploadKind = "doc"): Promise<void> {
    if (payloads.length === 0) throw new UploadError(`平台 ${this.config.key} 上传列表为空`);
    if (payloads.some((file) => !file.name)) throw new UploadError("上传文件名不能为空");
    // 平台性质校验：错的口、错的后缀、混发，在浏览器之前就拒
    assertUploads(
      this.config.key,
      this.uploadLimits(),
      kind === "image" ? { images: payloads } : { files: payloads },
    );
    await this.assertNoCaptcha();
    const cfg = this.cfg();
    await this.clearPendingUploads();
    const preExisting = new Set(await this.inputAreaChipTexts(cfg.upload_chip_selector));
    const target = await this.chooseUploadTarget(kind);
    if (target.mode === "static") {
      // 静态 input 直接灌文件：不碰鼠标、不用拖拽，最稳
      await target.locator.setInputFiles(
        payloads.map((file) => ({
          name: file.name,
          mimeType: file.mimeType ?? "application/octet-stream",
          buffer: file.buffer,
        })),
      );
    } else if (target.mode === "chooser") {
      await this.uploadViaChooser(payloads, kind);
    } else {
      await this.dropFiles(payloads, kind);
    }
    await this.waitUploadReady(payloads.map((file) => file.name), preExisting);
  }

  /** 图片直传（原名、不改名）：走平台图片口。 */
  async uploadImages(payloads: UploadPayload[]): Promise<void> {
    await this.uploadPayloads(payloads, "image");
  }

  async uploadPayload(name: string, buffer: Buffer, mimeType = "text/plain"): Promise<void> {
    await this.uploadPayloads([{ name, buffer, mimeType }]);
  }

  async uploadFile(path: string): Promise<void> {
    const buffer = await readFile(path);
    await this.uploadPayloads([{ name: basename(path), buffer, mimeType: "application/octet-stream" }]);
  }

  /** 平台的上传能力（老项目 `Provider.upload` 那套字段）。 */
  private uploadLimits(): UploadLimits {
    const upload = this.cfg().upload;
    return {
      docAccept: upload?.doc_accept ?? this.cfg().upload_accept ?? [],
      imageAccept: upload?.image_accept ?? [],
      mixedAllowed: upload?.mixed_allowed === true,
    };
  }

  /**
   * 等回答（流式）：状态机整段在页面里跑，增量通过 `__wpStreamEmit` 吐给 Node。
   * 思考区（配了 thinking_selectors）和回答区都增量吐。
   * 完成后只读一次最终文本，再校验围栏完整性 / 长度。
   */
  async waitAnswerStream(
    prompt: string,
    onDelta: (thinking: string, answer: string) => void,
    timeoutMs?: number,
  ): Promise<{ thinking: string; answer: string }> {
    if (!this.baseline) await this.captureBaseline(prompt);
    const cfg = this.cfg();
    const timeout = timeoutMs ?? cfg.answer_timeout_ms;
    const needStable = cfg.generating_selector
      ? cfg.stable_rounds
      : (cfg.fallback_stable_rounds > 0 ? cfg.fallback_stable_rounds : cfg.stable_rounds);
    const settleMs = Math.max(cfg.poll_ms, cfg.poll_ms * needStable);
    const streamCfg: PageStreamConfig = {
      messageSelector: await this.pickSelector(cfg.message_selector, true),
      answerSelector: await this.pickSelector(cfg.assistant_selector, false),
      userSelector: await this.pickSelector(cfg.user_selector, false),
      generatingSelector: await this.pickSelector(cfg.generating_selector, false),
      excludeSelectors: cfg.exclude_selectors ?? [],
      captchaCss: selectorCandidates(cfg.captcha_css).join(","),
      captchaTexts: cfg.captcha_texts ?? [],
      promptVariants: promptVariants(prompt),
      userRowBaseline: this.baseline!.users,
      doneText: cfg.done_text ?? "",
      needStable,
      settleMs,
      firstAnswerMs: cfg.first_answer_timeout_ms,
      thinkingSelector: selectorCandidates(cfg.thinking_selectors ?? []).join(","),
      // send() 已经确认新气泡出现，这里不再自己判一遍
      assumeSent: true,
    };
    let lastThinking = "";
    let lastAnswer = "";
    await this.scrollToBottom();
    let slot = streamEmitSlots.get(this.page);
    if (!slot) {
      slot = { emit: null };
      streamEmitSlots.set(this.page, slot);
      await this.page.exposeFunction("__wpStreamEmit", (payload: { thinking?: string; answer?: string }) => {
        slot!.emit?.(payload.thinking ?? "", payload.answer ?? "");
      });
    }
    slot.emit = (thinking: string, answer: string) => {
      if (thinking === lastThinking && answer === lastAnswer) return;
      lastThinking = thinking;
      lastAnswer = answer;
      onDelta(thinking, answer);
    };
    await installStreamWait(this.page, streamCfg);
    const result = await awaitAnswerStream(this.page, timeout);
    const where = `平台 ${this.config.key}`;
    if (result.state === "captcha") {
      throw new CaptchaError(`${where} 等回答期间弹出安全验证，这一轮不算`);
    }
    if (result.state === "no_start") {
      throw new WebPilotError(
        "NO_ANSWER_STARTED",
        `平台 ${this.config.key} 的消息已经进会话，但 ${this.cfg().first_answer_timeout_ms}ms 内站点一个字都没写`
        + "（只开了个空的回答气泡）：上游没回，或被限流。",
      );
    }
    if (result.state !== "done") {
      const detail = result.state === "timeout"
        ? `${timeout}ms 内没有新的 DOM 变化`
        : `状态机异常（${result.state}）`;
      throw new WebPilotError(
        "TIMEOUT",
        `等待回答超时（${detail}，${where}）：发出=${result.sawPrompt ? "是" : "否"}`
        + ` 见过生成=${result.sawGenerating ? "是" : "否"} 尾巴=${JSON.stringify((result.answer || "").slice(-80))}`
        + ` ${await this.visibilityHint()}`
        + (result.sawPrompt && !result.sawGenerating
          ? " ← 消息发出去了，但站点一直没开始生成：上游没回，或被限流"
          : ""),
      );
    }
    // 完成后重新读一次最终文本（页面状态机里的是稳定判定时的快照）。
    const thinking = await this.thinkingText().catch(() => result.thinking);
    const snapshot = await this.assistantScan(true);
    const answer = PlaywrightChatPage.mergeUnterminatedHeredoc(
      this.normalizeAnswer(snapshot.texts.at(-1) ?? result.answer, cfg.anchor_normalize),
    );
    if (!answer) throw new WebPilotError("TIMEOUT", `等待回答超时（${where} 回答区为空）`);
    log(`[wait] ${where} 答完 ${Math.round(result.elapsedMs / 1000)}s（${answer.length} 字${thinking ? ` + 思考区 ${thinking.length} 字` : ""}）`);
    if (cfg.answer_max_len > 0 && answer.length > cfg.answer_max_len) {
      throw new WebPilotError(
        "ANSWER_TRUNCATED",
        `平台 ${this.config.key} 回答超长（${answer.length} 字 > answer_max_len ${cfg.answer_max_len}），抓到的是半截内容，不当答案返回。尾巴：${JSON.stringify(answer.slice(-80))}`,
      );
    }
    const fenceWarning = PlaywrightChatPage.incompleteFenceWarning(answer, this.config.key);
    if (fenceWarning) log(`⚠ ${fenceWarning}`);
    return { thinking, answer };
  }

  /**
   * 等回答：状态机整段在页面里跑（`src/page_wait.ts`），Node 只 await 一个 Promise。
   * 完成后只读一次最终文本，再校验围栏完整性 / 长度。
   */
  async waitAnswer(prompt: string, timeoutMs?: number): Promise<string> {
    if (!this.baseline) await this.captureBaseline(prompt);
    const cfg = this.cfg();
    const timeout = timeoutMs ?? cfg.answer_timeout_ms;
    const needStable = cfg.generating_selector
      ? cfg.stable_rounds
      : (cfg.fallback_stable_rounds > 0 ? cfg.fallback_stable_rounds : cfg.stable_rounds);
    const settleMs = Math.max(cfg.poll_ms, cfg.poll_ms * needStable);
    await installWait(this.page, {
      messageSelector: await this.pickSelector(cfg.message_selector, true),
      answerSelector: await this.pickSelector(cfg.assistant_selector, false),
      userSelector: await this.pickSelector(cfg.user_selector, false),
      generatingSelector: await this.pickSelector(cfg.generating_selector, false),
      excludeSelectors: cfg.exclude_selectors ?? [],
      captchaCss: selectorCandidates(cfg.captcha_css).join(","),
      captchaTexts: cfg.captcha_texts ?? [],
      promptVariants: promptVariants(prompt),
      userRowBaseline: this.baseline!.users,
      doneText: cfg.done_text ?? "",
      needStable,
      settleMs,
      firstAnswerMs: cfg.first_answer_timeout_ms,
    });
    const result = await awaitAnswer(this.page, timeout);
    const where = `平台 ${this.config.key}`;
    if (result.state === "captcha") {
      throw new CaptchaError(`${where} 等回答期间弹出安全验证，这一轮不算`);
    }
    if (result.state === "no_start") {
      throw new WebPilotError(
        "NO_ANSWER_STARTED",
        `平台 ${this.config.key} 的消息已经进会话，但 ${this.cfg().first_answer_timeout_ms}ms 内站点一个字都没写`
        + "（只开了个空的回答气泡）：上游没回，或被限流。",
      );
    }
    if (result.state !== "done") {
      const detail = result.state === "timeout"
        ? `${timeout}ms 内没有新的 DOM 变化`
        : `状态机异常（${result.state}）`;
      throw new WebPilotError(
        "TIMEOUT",
        `等待回答超时（${detail}，${where}）：发出=${result.sawPrompt ? "是" : "否"}`
        + ` 见过生成=${result.sawGenerating ? "是" : "否"} 尾巴=${JSON.stringify((result.text || "").slice(-80))}`
        + ` ${await this.visibilityHint()}`
        + (result.sawPrompt && !result.sawGenerating
          ? " ← 消息发出去了，但站点一直没开始生成：上游没回，或被限流"
          : ""),
      );
    }
    const snapshot = await this.assistantScan(true);
    const answer = PlaywrightChatPage.mergeUnterminatedHeredoc(
      this.normalizeAnswer(snapshot.texts.at(-1) ?? "", cfg.anchor_normalize),
    );
    if (!answer) throw new WebPilotError("TIMEOUT", `等待回答超时（${where} 回答区为空）`);
    log(`[wait] ${where} 答完 ${Math.round(result.elapsedMs / 1000)}s（${answer.length} 字）`);
    // 截断必须报错：answer_max_len 配了而回答超长，说明模型没按约定写完，
    // 返回半截就是静默降级。明确抛 ANSWER_TRUNCATED，由客户端决定怎么办。
    if (cfg.answer_max_len > 0 && answer.length > cfg.answer_max_len) {
      throw new WebPilotError(
        "ANSWER_TRUNCATED",
        `平台 ${this.config.key} 回答超长（${answer.length} 字 > answer_max_len ${cfg.answer_max_len}），抓到的是半截内容，不当答案返回。尾巴：${JSON.stringify(answer.slice(-80))}`,
      );
    }
    const fenceWarning = PlaywrightChatPage.incompleteFenceWarning(answer, this.config.key);
    if (fenceWarning) log(`⚠ ${fenceWarning}`);
    return answer;
  }

  /** 候选里第一个在页面上命中的选择器（状态机只吃一个字符串）。必填项缺配置直接报错。 */
  private async pickSelector(value: SelectorValue | undefined, required: boolean): Promise<string> {
    const candidates = selectorCandidates(value);
    if (candidates.length === 0) {
      if (required) throw new SelectorError(`平台 ${this.config.key} 缺少消息区选择器: ${JSON.stringify(value ?? null)}`);
      return "";
    }
    for (const sel of candidates) {
      const count = await this.page.locator(sel).count().catch(() => 0);
      if (count > 0) return sel;
    }
    return candidates[0]!; // 页面上还没渲染：先装上，状态机自己等节点出现
  }

  async screenshot(path: string): Promise<void> {
    await this.page.screenshot({ path });
  }
}

export async function findInput(page: Page, selector: SelectorValue): Promise<Locator> {
  const first = selectorCandidates(selector)[0] ?? "";
  return page.locator(first).first();
}
