/**
 * New API 游乐场真机测试的浏览器约定（对齐 AIweb2mcp 的 CDP 模式）。
 *
 * 规矩：
 * 1. **一个浏览器干到底**：优先接管已在跑的那个 Chrome（CDP 9222）；没有再自己起一个持久
 *    profile（/tmp），起完也不关，留给下次复用。
 * 2. **只登录一次**：profile 里已有登录态就绝不登录；真需要登录，整个进程最多登录 1 次。
 *    New API 登录接口按 IP 内存限速，脚本反复登录会把整个 IP 打成 429（只有等窗口或重启进程恢复）。
 * 3. **绝不 reload**：reload 会重走 refresh token 轮换，旧 token 被复用 → 会话被撤 → 跳登录。
 */
import { spawn } from "node:child_process";
import { existsSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright";

export const NEWAPI_SITE = process.env.NEWAPI_URL ?? "http://192.168.31.213:3000/playground";
export const NEWAPI_CDP_PORT = Number(process.env.NEWAPI_CDP_PORT ?? 9222);
export const NEWAPI_CDP = process.env.NEWAPI_CDP ?? `http://127.0.0.1:${NEWAPI_CDP_PORT}`;
export const NEWAPI_PROFILE = process.env.NEWAPI_PROFILE ?? "/tmp/webpilot-newapi-profile";

const USER = process.env.NEWAPI_USER ?? "root";
const PASS = process.env.NEWAPI_PASS ?? "123456";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 本进程最多允许登录的次数（成功或失败都算）。 */
let loginAttempts = 0;
const MAX_LOGIN_ATTEMPTS = 1;

export interface BrowserHandle {
  context: BrowserContext;
  page: Page;
  /** true=本次自己起的（进程留着不关，下次接管） */
  launched: boolean;
}

/** 端口上是否已经有 Chrome 在跑（用 /json/version 判断，不猜 pid）。 */
async function cdpAlive(): Promise<boolean> {
  try {
    const res = await fetch(`${NEWAPI_CDP}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

/** profile 是否被别的 Chrome 实例占着（SingletonLock 指向活进程）。 */
function profileBusy(): number | null {
  const lock = join(NEWAPI_PROFILE, "SingletonLock");
  if (!existsSync(lock)) return null;
  const pid = Number(readlinkSync(lock).split("-").pop());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return existsSync(`/proc/${pid}`) ? pid : null;
}

function findPlayground(context: BrowserContext): Page | null {
  return context.pages().find((item) => item.url().includes("/playground")) ?? null;
}

/**
 * 拿到那个「唯一的浏览器」：已在跑就接管，没跑就用持久 profile 起一个并留着。
 * 绝不在已有实例时再起第二个（两个实例共用一个 profile 会互相踩 refresh token）。
 */
export async function ensureBrowser(): Promise<BrowserHandle> {
  if (await cdpAlive()) {
    const browser = await chromium.connectOverCDP(NEWAPI_CDP);
    const context = browser.contexts()[0];
    if (!context) throw new Error("CDP 已连上但没有 context");
    const page = findPlayground(context) ?? context.pages()[0];
    if (!page) throw new Error("CDP 已连上但没有页面：请先在这个 Chrome 里打开游乐场");
    console.log(`接管已在跑的 Chrome（:${NEWAPI_CDP_PORT}），页面 ${page.url()}`);
    return { context, page, launched: false };
  }
  const busy = profileBusy();
  if (busy !== null) {
    throw new Error(`profile ${NEWAPI_PROFILE} 被 pid ${busy} 占用但 ${NEWAPI_CDP} 连不上：先关掉那个 Chrome 或指定 NEWAPI_CDP_PORT`);
  }
  // 用 detached 方式起 Chrome：脚本退出后浏览器仍然活着，下次直接接管（不用重复登录）
  const chrome = spawn(process.env.CHROME_PATH || "/usr/bin/google-chrome", [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${NEWAPI_CDP_PORT}`,
    `--user-data-dir=${NEWAPI_PROFILE}`,
    "--window-size=1440,1000",
    NEWAPI_SITE,
  ], { detached: true, stdio: "ignore" });
  chrome.unref();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && !(await cdpAlive())) await sleep(200);
  if (!(await cdpAlive())) throw new Error(`Chrome 起来后 CDP :${NEWAPI_CDP_PORT} 仍连不上（pid ${chrome.pid ?? "?"}）`);
  const browser = await chromium.connectOverCDP(NEWAPI_CDP);
  const context = browser.contexts()[0];
  if (!context) throw new Error("新起的 Chrome 没有 context");
  const page = findPlayground(context) ?? context.pages()[0];
  if (!page) throw new Error("新起的 Chrome 没有页面");
  await page.waitForLoadState("domcontentloaded").catch(() => undefined);
  console.log(`起了 Chrome pid=${chrome.pid ?? "?"} profile=${NEWAPI_PROFILE} cdp=:${NEWAPI_CDP_PORT}（脚本退出后继续存活，下次直接接管）`);
  return { context, page, launched: true };
}

/** 只在 /sign-in 页面上做一次登录；整进程最多 1 次。 */
async function loginOnce(page: Page): Promise<void> {
  if (loginAttempts >= MAX_LOGIN_ATTEMPTS) {
    throw new Error(`已尝试登录 ${loginAttempts} 次仍不可用：不再重试（New API 登录按 IP 限速，反复登录会打成 429）`);
  }
  loginAttempts += 1;
  console.log(`[login] 第 ${loginAttempts}/${MAX_LOGIN_ATTEMPTS} 次登录 ${page.url()}`);
  await page.locator('input[name="username"]').fill(USER);
  await page.locator('input[name="password"]').fill(PASS);
  await page.locator('button[type="submit"]').first().click();
  for (let i = 0; i < 20; i += 1) {
    await sleep(1000);
    if (!page.url().includes("sign-in")) return;
    const body = await page.evaluate(() => document.body.innerText || "");
    if (body.includes("429")) {
      throw new Error("登录被限速（429）：停手，等窗口过期或重启 new-api，不要再重试");
    }
  }
  throw new Error(`登录后仍未离开登录页：${page.url()}`);
}

/** 等输入框可见；被踢到登录页就登录（只一次）。 */
export async function ensurePlayground(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await page.locator('textarea[name="message"]').isVisible().catch(() => false)) return;
    if (page.url().includes("sign-in")) {
      await loginOnce(page);
      continue;
    }
    await sleep(1500);
  }
  throw new Error(`New API 游乐场未就绪：url=${page.url()}`);
}

/** 游乐场里切换模型：点 combobox → 选列表项 → 复核按钮文本。 */
export async function selectModel(page: Page, name: string): Promise<void> {
  const trigger = page.locator('button[role="combobox"]').last();
  if ((await trigger.innerText()).includes(name)) return;
  await trigger.click();
  await sleep(800);
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const option = page.locator('[role="option"]').filter({ hasText: new RegExp(`^${escaped}$`) }).first();
  await option.waitFor({ state: "visible", timeout: 15_000 });
  await option.click();
  await sleep(800);
  const now = (await trigger.innerText()).trim();
  if (!now.includes(name)) throw new Error(`切换模型失败：期望 ${name}，当前 ${JSON.stringify(now)}`);
}
