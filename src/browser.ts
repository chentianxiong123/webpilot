/** 真浏览器 CDP 连接层：只连接现有 Chrome，复用已有 tab，绝不新开/关闭 tab。 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { BrowserError } from "./errors.ts";
import { log } from "./log.ts";

const fingerprintChecked = new WeakSet<Page>();

/**
 * 指纹自检（只记日志，不拦）：软渲染是最明显的「不是真人浏览器」特征。
 *
 * 无头 / 容器 / Xvfb 里 WebGL 会退成 SwiftShader 或 llvmpipe，站点一眼能看出来。
 * 老项目 `docs/browser-stealth.md` 里 Xvfb 方案被否就是这个原因（虚拟屏没有真 GPU）。
 * 有真 GPU 时这里什么都不说。
 */
export async function checkFingerprint(page: Page): Promise<void> {
  if (fingerprintChecked.has(page)) return;
  fingerprintChecked.add(page);
  let fp: { gpu: string; webdriver: boolean; plugins: number };
  try {
    fp = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      const ext = gl?.getExtension("WEBGL_debug_renderer_info");
      return {
        gpu: gl && ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "",
        webdriver: Boolean((navigator as unknown as { webdriver?: unknown }).webdriver),
        plugins: navigator.plugins.length,
      };
    });
  } catch {
    return; // 页面还没起来，下一轮再查（WeakSet 没记，这里其实已经记了，取不到就放弃）
  }
  const software = /swiftshader|llvmpipe|software|mesa offscreen|angle \(google, vulkan 1\.\d+ \(swiftshader/i.test(fp.gpu);
  if (software || fp.webdriver || fp.plugins === 0) {
    log(`⚠ 指纹像自动化环境：GPU=${fp.gpu || "取不到"} webdriver=${fp.webdriver} 插件=${fp.plugins}`);
    log("  无头/容器/Xvfb 下 WebGL 会退成软件渲染，站点很容易认出来。要真指纹就上真机 + 真 GPU。");
  }
}

/** 用户当前正在看的那个 tab（我们自己操作的 tab 除外）：切回来用。 */
export async function activeOtherPage(pages: Page[], mine: Page): Promise<Page | null> {
  for (const page of pages) {
    if (page === mine || page.isClosed()) continue;
    try {
      const visible = await page.evaluate(() => document.visibilityState === "visible");
      if (visible) return page;
    } catch {
      // 页面可能正在导航，跳过
    }
  }
  return null;
}

export class CdpSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private readonly cdpUrl: string;

  constructor(cdpUrl: string) {
    if (!cdpUrl) throw new BrowserError("缺少 cdp_url");
    this.cdpUrl = cdpUrl;
  }

  async connect(): Promise<void> {
    if (this.browser?.isConnected()) return;
    try {
      this.browser = await chromium.connectOverCDP(this.cdpUrl);
    } catch (error) {
      throw new BrowserError(`连接 CDP 失败 (${this.cdpUrl}): ${(error as Error).message}`);
    }
    const contexts = this.browser.contexts();
    if (contexts.length === 0) throw new BrowserError("CDP 浏览器没有可用的 context");
    this.context = contexts[0]!;
  }

  isConnected(): boolean {
    return this.browser?.isConnected() === true;
  }

  getContext(): BrowserContext {
    if (!this.context) throw new BrowserError("尚未连接 CDP");
    return this.context;
  }

  /** 只列现有页面，不创建新页面。 */
  pages(): Page[] {
    const ctx = this.getContext();
    return ctx.pages().filter((page) => !page.isClosed());
  }

  /** 按当前打开的 tab 查找页面；找不到明确报错，绝不新开 tab。 */
  findPage(urlContains: string, exactUrl?: string): Page {
    const candidates = this.pages().filter((page) => {
      const url = page.url();
      return url.includes(urlContains) && (exactUrl === undefined || url === exactUrl);
    });
    if (candidates.length === 0) {
      throw new BrowserError(`没有找到匹配的已打开标签页: ${exactUrl ?? urlContains}（不会新开 tab）`);
    }
    return candidates[candidates.length - 1]!;
  }

  async goto(page: Page, url: string, readySelector?: string): Promise<void> {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (readySelector) {
      await page.locator(readySelector).first().waitFor({ state: "visible", timeout: 20_000 });
    }
  }

  /** 只断开引用，不关闭用户的持久浏览器/页面。 */
  disconnect(): void {
    this.browser = null;
    this.context = null;
  }
}

/** 轮询 CDP /json/version 直到就绪；用于刚启动的 Chrome。 */
export async function waitForCdp(cdpUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${cdpUrl.replace(/\/$/, "")}/json/version`);
      if (response.ok) return;
    } catch {
      // Chrome 还没起来，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new BrowserError(`CDP 启动超时 (${cdpUrl})`);
}

/**
 * 把窗口一次性挪到屏幕外（**不抢用户焦点**）。老项目实测：
 * CDP 会把 `left` clamp 到显示器外（≈12617），`windowState` 仍是 `normal`——
 * 所以后续 `bringToFront()` 只切 tab，不会把窗口拉回用户眼前，也不影响 GPU/UA。
 *
 * 只用于**我们自己起的浏览器**（`profiles launch`）。接管用户那个 Chrome 时绝不调，
 * 那是人家的窗口。
 */
export async function moveWindowOffscreen(cdpUrl: string): Promise<void> {
  const browser = await chromium.connectOverCDP(cdpUrl);
  try {
    const context = browser.contexts()[0];
    const page = context?.pages()[0];
    if (!context || !page) throw new BrowserError("CDP 浏览器没有可用页面，无法移动窗口");
    const cdp = await context.newCDPSession(page);
    const { windowId } = (await cdp.send("Browser.getWindowForTarget")) as { windowId: number };
    // 最大化/最小化状态下改坐标无效：先恢复 normal，再给一个远超屏幕的 left。
    // 实测（本机 1920x1080）left 被 clamp 到 12617，windowState 仍是 normal，
    // 页面 visibilityState=visible（CDP 输入不会被挂起）。
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await cdp.send("Browser.setWindowBounds", { windowId, bounds: { left: 99_999, top: 0, width: 1280, height: 720 } });
  } finally {
    // connectOverCDP 拿到的 browser，close() 只是断开连接，不关浏览器
    await browser.close().catch(() => undefined);
  }
}

export async function openExistingPage(cdpUrl: string, urlContains: string): Promise<{ session: CdpSession; page: Page }> {
  const session = new CdpSession(cdpUrl);
  await session.connect();
  const page = session.findPage(urlContains);
  return { session, page };
}
