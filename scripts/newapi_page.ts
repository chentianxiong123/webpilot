/** New API 游乐场页面准备：登录态复用 + 首屏偶发不 hydrate 时重试。仅用于手动冒烟。 */
import type { Page } from "playwright";

export const NEWAPI_SITE = process.env.NEWAPI_URL ?? "http://192.168.31.213:3000/playground";
const USER = process.env.NEWAPI_USER ?? "root";
const PASS = process.env.NEWAPI_PASS ?? "123456";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function loginIfNeeded(page: Page): Promise<boolean> {
  const password = page.locator('input[name="password"]');
  if ((await password.count()) === 0) return false;
  await page.locator('input[name="username"]').fill(USER);
  await password.fill(PASS);
  await page.locator('button[type="submit"]').first().click();
  await sleep(4000);
  return true;
}

/**
 * 保证进入 playground 且输入框可见；失败抛错（不静默降级）。
 * profile 复用登录态；New API 登录有限速，429 时等待后重试，不反复硬撞。
 */
export async function ensurePlayground(page: Page): Promise<void> {
  let logins = 0;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (await page.locator('textarea[name="message"]').isVisible().catch(() => false)) return;
    if (logins < 3 && (await page.locator('input[name="password"]').count()) > 0) {
      logins += 1;
      await loginIfNeeded(page);
      const body = await page.evaluate(() => document.body.innerText || "");
      if (body.includes("429")) {
        console.log("LOGIN_429: 等待 60s 后重试（New API 登录限速）");
        await sleep(60_000);
      }
      continue;
    }
    await page.goto(NEWAPI_SITE, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await sleep(2500);
  }
  const body = await page.evaluate(() => (document.body.innerText || "").slice(-400)).catch(() => "");
  throw new Error(`New API 游乐场未就绪：url=${page.url()} text=${JSON.stringify(body)}`);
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
