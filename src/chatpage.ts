/** 真网页聊天页驱动：拟人输入、事件轮询判稳、URL/标题两种浏览器续接。 */
import type { Locator, Page } from "playwright";
import { CaptchaError, SessionLostError, WebPilotError } from "./errors.ts";
import { DEFAULT_PLATFORM, type ChatPlatformConfig } from "./config.ts";

interface AnswerBaseline {
  count: number;
  last: string;
  prompt: string;
}

function norm(text: string): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function effective(cfg: ChatPlatformConfig): ChatPlatformConfig & typeof DEFAULT_PLATFORM {
  return { ...DEFAULT_PLATFORM, ...cfg };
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

  async waitReady(): Promise<void> {
    const selector = this.config.ready_selector;
    if (!selector) return;
    await this.page.locator(selector).first().waitFor({ state: "visible", timeout: 20_000 });
  }

  async currentCid(): Promise<string> {
    const cfg = this.cfg();
    if (cfg.conversation_mode === "url") {
      const pattern = new RegExp(cfg.conversation_id_pattern!);
      const match = pattern.exec(this.page.url());
      return match?.[1] ?? "";
    }
    const active = this.config.sidebar_active_selector;
    if (active) {
      const text = await this.page.locator(active).first().textContent({ timeout: 2_000 }).catch(() => null);
      if (text) return norm(text);
    }
    const items = this.page.locator(this.config.sidebar_item_selector!);
    const count = await items.count();
    for (let i = 0; i < count; i += 1) {
      const item = items.nth(i);
      if (await item.evaluate((el) => el.classList.contains("active")).catch(() => false)) {
        return norm((await item.textContent()) ?? "");
      }
    }
    return "";
  }

  async resume(cid: string): Promise<void> {
    if (!cid) throw new SessionLostError("续接 cid 为空，拒绝继续");
    const cfg = this.cfg();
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
      const messages = await this.page.locator(this.config.message_selector).count();
      if (messages === 0 && this.config.assistant_selector) {
        throw new SessionLostError(`续接后会话无历史内容: ${cid}`);
      }
      return;
    }

    // title 模式：在侧边栏找匹配标题并点击，再复核当前标题
    await this.waitReady();
    const current = await this.currentCid();
    if (current === cid) return;
    const items = this.page.locator(this.config.sidebar_item_selector!);
    const count = await items.count();
    let clicked = false;
    for (let i = 0; i < count; i += 1) {
      const item = items.nth(i);
      const title = norm((await item.textContent().catch(() => "")) ?? "");
      if (title === cid || title.startsWith(cid) || cid.startsWith(title)) {
        await item.click({ timeout: 5_000 });
        clicked = true;
        break;
      }
    }
    if (!clicked) throw new SessionLostError(`侧边栏找不到会话「${cid.slice(0, 30)}」`);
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

  async send(text: string): Promise<void> {
    if (!text) throw new WebPilotError("INPUT", "发送内容不能为空");
    await this.assertNoCaptcha();
    await this.captureBaseline(text);

    const cfg = this.cfg();
    const box = this.page.locator(this.config.input_selector).first();
    await box.waitFor({ state: "visible", timeout: 15_000 });
    await box.click();
    if (text.length > cfg.paste_threshold || text.includes("\n")) {
      await box.fill(text);
    } else {
      for (const ch of text) {
        await box.pressSequentially(ch, { delay: cfg.typing_min_ms + Math.floor(Math.random() * Math.max(1, cfg.typing_max_ms - cfg.typing_min_ms + 1)) });
      }
    }
    if (this.config.send_selector) {
      await this.page.locator(this.config.send_selector).first().click();
    } else {
      await this.page.keyboard.press("Enter");
    }
  }

  private async captureBaseline(prompt: string): Promise<void> {
    const texts = await this.assistantTexts();
    this.baseline = { count: texts.length, last: texts.at(-1) ?? "", prompt };
  }

  private async assistantTexts(): Promise<string[]> {
    const selector = this.config.assistant_selector ?? this.config.message_selector;
    const exclude = this.cfg().exclude_selectors;
    return await this.page.evaluate(({ selector, exclude }) => {
      const clean = (el: Element): string => {
        const clone = el.cloneNode(true) as Element;
        for (const sel of exclude) clone.querySelectorAll(sel).forEach((node) => node.remove());
        return ((clone as HTMLElement).innerText || "").trim();
      };
      return Array.from(document.querySelectorAll(selector)).map(clean);
    }, { selector, exclude }).then((texts) => texts.map((text) => text.trim()));
  }

  private async promptVisible(prompt: string): Promise<boolean> {
    if (!this.config.user_selector) return true;
    return await this.page.evaluate(({ selector, promptNorm }) => {
      const norm = (value: string) => (value || "").replace(/\s+/g, " ").trim();
      return Array.from(document.querySelectorAll(selector)).some((el) => {
        const text = norm((el as HTMLElement).innerText || "");
        return text === promptNorm || text.includes(promptNorm);
      });
    }, { selector: this.config.user_selector, promptNorm: norm(prompt) });
  }

  private async generating(): Promise<boolean> {
    const selector = this.config.generating_selector;
    if (!selector) return false;
    return await this.page.evaluate((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((el) => {
        const style = getComputedStyle(el);
        return style.display !== "none" && style.visibility !== "hidden" && (el as HTMLElement).offsetParent !== null;
      });
    }, selector);
  }

  private async assertNoCaptcha(): Promise<void> {
    const cfg = this.cfg();
    const css = cfg.captcha_css;
    if (css.length > 0) {
      const visible = await this.page.evaluate((selectors) => {
        return selectors.some((selector) => Array.from(document.querySelectorAll(selector)).some((el) => {
          const style = getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && (el as HTMLElement).offsetParent !== null;
        }));
      }, css);
      if (visible) throw new CaptchaError(`平台 ${this.config.key} 出现安全验证（CSS）`);
    }
    const body = await this.page.evaluate(() => document.body?.innerText ?? "");
    const hit = cfg.captcha_texts.find((text) => body.includes(text));
    if (hit) throw new CaptchaError(`平台 ${this.config.key} 出现安全验证：${hit}`);
  }

  async waitAnswer(prompt: string, timeoutMs?: number): Promise<string> {
    if (!this.baseline) await this.captureBaseline(prompt);
    const cfg = this.cfg();
    const timeout = timeoutMs ?? cfg.answer_timeout_ms;
    const deadline = Date.now() + timeout;
    let stable = 0;
    let last = "";

    while (Date.now() < deadline) {
      await this.assertNoCaptcha();
      if (!(await this.promptVisible(prompt))) {
        await sleep(cfg.poll_ms);
        continue;
      }

      const texts = (await this.assistantTexts()).filter((text) => text !== "" && norm(text) !== norm(prompt));
      const candidate = texts.length > this.baseline!.count
        ? texts[texts.length - 1]!
        : (texts.at(-1) !== this.baseline!.last ? texts.at(-1) ?? "" : "");

      if (!candidate || /^(思考中|正在思考|正在执行|生成中)/.test(candidate) || await this.generating()) {
        stable = 0;
        last = candidate;
        await sleep(cfg.poll_ms);
        continue;
      }

      const comparable = norm(candidate);
      if (comparable === norm(last)) stable += 1;
      else {
        stable = 0;
        last = candidate;
      }
      if (stable >= cfg.stable_rounds) return candidate;
      await sleep(cfg.poll_ms);
    }
    throw new WebPilotError("TIMEOUT", `等待回答超时（${timeout}ms，平台 ${this.config.key}）`);
  }

  async screenshot(path: string): Promise<void> {
    await this.page.screenshot({ path });
  }
}

export async function findInput(page: Page, selector: string): Promise<Locator> {
  return page.locator(selector).first();
}
