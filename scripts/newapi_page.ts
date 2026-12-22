/**
 * New API 游乐场页面准备（仅手动冒烟用）。
 *
 * 硬规矩：**绝不代登录**。New API 的登录接口有按 IP 的内存限速，脚本反复登录会把
 * 整个 IP 打成 429（只有等窗口过期或重启进程才恢复）。所以这里只连接用户已经手工
 * 登录好的 Chrome（CDP），登录态由人负责。
 */
import type { Page } from "playwright";

export const NEWAPI_SITE = process.env.NEWAPI_URL ?? "http://192.168.31.213:3000/playground";
// 对齐 AIweb2mcp 的真机测试约定：连接用户已开着的 Chrome（--remote-debugging-port=9222）
export const NEWAPI_CDP = process.env.NEWAPI_CDP ?? "http://127.0.0.1:9222";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 在已连接的 Chrome 里找到游乐场页面；找不到明确报错（不新开 tab）。 */
export async function findPlaygroundPage(
  ctx: { pages(): Page[] },
): Promise<Page> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const page = ctx.pages().find((item) => item.url().includes("/playground"));
    if (page) return page;
    await sleep(200);
  }
  throw new Error(`CDP 里没有 /playground 页面（现有：${ctx.pages().map((p) => p.url()).join(", ") || "无"}）`);
}

/** 等输入框可见；若被踢到登录页，直接报错让人手工登录，绝不代登录。 */
export async function ensurePlayground(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (await page.locator('textarea[name="message"]').isVisible().catch(() => false)) return;
    if (page.url().includes("sign-in")) {
      throw new Error(
        `游乐场需要登录（当前 ${page.url()}）：请在这个 Chrome 窗口里手工登录一次，脚本不会代登录（New API 登录按 IP 限速，脚本反复登录会打成 429）`,
      );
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
