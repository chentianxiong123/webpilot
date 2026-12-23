/**
 * 真机跑之前的只读体检：接管已有 Chrome，检查游乐场是否可打，不发送任何消息（不烧额度）。
 *
 *   npm run preflight:newapi
 *   NEWAPI_STATE_DIR=/tmp/webpilot-newapi-service/state npm run preflight:newapi
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { NEWAPI_CDP, NEWAPI_SITE, ensureBrowser, ensurePlayground } from "./newapi_page.ts";

const MODEL = process.env.NEWAPI_MODEL ?? "agnes/agnes-3.0-flash";
const STATE_DIR = process.env.NEWAPI_STATE_DIR ?? "/tmp/webpilot-newapi-service/state";

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { error: (error as Error).message };
  }
}

async function main(): Promise<void> {
  const { page, launched } = await ensureBrowser();
  await ensurePlayground(page);
  const problems: string[] = [];

  const url = page.url();
  if (!url.includes("/playground")) problems.push(`当前 tab 不在游乐场: ${url}`);

  const inputVisible = await page.locator('textarea[name="message"]').isVisible().catch(() => false);
  if (!inputVisible) problems.push("输入框 textarea[name=message] 不可见");

  // 空输入框时发送按钮是 disabled 的（站点行为），所以只要求存在且有一个可见。
  const submitCount = await page.locator('button[type="submit"]').count();
  const sendVisible = await page.locator('button[type="submit"]:visible').count() > 0;
  if (submitCount === 0) problems.push("没有 button[type=submit]");
  else if (!sendVisible) problems.push("发送按钮 button[type=submit] 全部不可见");
  const sendDisabled = sendVisible
    ? await page.locator('button[type="submit"]:visible').first().isDisabled().catch(() => false)
    : null;

  const clearVisible = await page.locator('button[aria-label="清空聊天历史"]').isVisible().catch(() => false);
  if (!clearVisible) problems.push("清空聊天历史按钮不可见（场景重置会失败）");

  const trigger = page.locator('button[role="combobox"]').last();
  const model = (await trigger.innerText().catch(() => "")).trim().split("\n")[0]!.trim();
  if (!model.includes(MODEL)) problems.push(`当前模型 ${JSON.stringify(model)} 不是 ${MODEL}（用 --model 或页面里切换）`);

  const bubbles = await page.locator(".is-assistant div.size-full.min-w-0.text-pretty").count();
  const limits = await readJson(join(STATE_DIR, "limits.json"));
  const usage = await readJson(join(STATE_DIR, "usage.json"));

  console.log(JSON.stringify({
    ok: problems.length === 0,
    cdp: NEWAPI_CDP,
    site: NEWAPI_SITE,
    launched_chrome: launched,
    page_url: url,
    model,
    logged_in: inputVisible,
    submit_buttons: submitCount,
    send_button_visible: sendVisible,
    send_button_disabled: sendDisabled,
    clear_button: clearVisible,
    assistant_bubbles: bubbles,
    state_dir: STATE_DIR,
    limits,
    usage,
    problems,
  }, null, 2));

  if (problems.length > 0) {
    console.error("体检不通过：先修上面的问题，再跑真机场景。");
    process.exitCode = 1;
  }
}

await main();
