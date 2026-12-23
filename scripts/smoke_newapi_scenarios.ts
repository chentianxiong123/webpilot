/**
 * 真机场景冒烟（New API 游乐场，烧额度，逐条跑）：SCENARIO=S4 npm run test:browser
 *
 * 场景本身在 `scripts/scenarios.ts`，与离线 e2e（`tests/scenarios_e2e.test.ts`）共用同一份定义。
 * 这里只负责真机侧的东西：接管已有 Chrome、清空会话（绝不 reload）、起网关。
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "playwright";
import { loadPlatformConfigFile } from "../src/config.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import { ensureBrowser, ensurePlayground, selectModel, NEWAPI_CDP } from "./newapi_page.ts";
import { runScenarios } from "./scenarios.ts";

const MODEL = process.env.NEWAPI_MODEL ?? "agnes/agnes-3.0-flash";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * 清空游乐场会话：只用页面自带「清空聊天历史」，绝不 reload。
 * reload 会重新走 refresh token 轮换（旧 token 被复用 → 会话被撤 → 跳登录页）。
 */
async function clearPlayground(page: Page, supervisor: TargetSupervisor): Promise<void> {
  const answers = () => page.evaluate(() => document.querySelectorAll(".is-assistant").length);
  if ((await answers()) === 0) {
    await supervisor.reconcile();
    return;
  }
  const dialog = page.locator('[role="alertdialog"]');
  const confirm = dialog.locator("button").filter({ hasText: /^清空$/ }).last();
  if ((await dialog.count()) === 0) {
    const clear = page.locator('button[aria-label="清空聊天历史"]').last();
    if ((await clear.count()) === 0) {
      throw new Error("找不到「清空聊天历史」按钮：拒绝 reload（会触发 refresh 轮换），请确认游乐场可交互");
    }
    if (await clear.isDisabled()) throw new Error("「清空聊天历史」按钮是 disabled：游乐场可能仍在生成中");
    await clear.click({ timeout: 15_000 });
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
  }
  await confirm.click({ timeout: 10_000 });
  for (let i = 0; i < 24; i += 1) {
    if ((await answers()) === 0) {
      await supervisor.reconcile();
      return;
    }
    await sleep(500);
  }
  throw new Error(`清空会话失败：仍剩 ${await answers()} 条回答`);
}

const stateDir = await mkdtemp(join(tmpdir(), "webpilot-newapi-scn-state-"));
const platform = await loadPlatformConfigFile("platform.newapi.json");
let server: OpenAiServer | null = null;
let supervisor: TargetSupervisor | null = null;
try {
  const handle = await ensureBrowser();
  const page = handle.page;
  await ensurePlayground(page);
  await selectModel(page, MODEL);
  // 不传 pollIntervalMs：走生产默认的纯事件驱动 reconcile
  supervisor = new TargetSupervisor({ cdpUrl: NEWAPI_CDP, platforms: [platform], stateDir });
  await supervisor.start();
  const current = supervisor;
  server = new OpenAiServer({
    backend: { models: () => [platform.key], ask: (model, text) => current.chat(model, text) },
    port: 0,
  });
  const api = await server.listen();
  console.log("API:", api, "MODEL:", MODEL);

  const results = await runScenarios({
    api,
    platform: platform.key,
    reset: () => clearPlayground(page, current),
    pageText: () => page.evaluate(() => document.body.innerText || ""),
  }, { only: process.env.SCENARIO ?? "" });

  console.log("\n==== 汇总 ====");
  for (const item of results) console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name}${item.ok ? "" : `  → ${item.detail}`}`);
  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exitCode = failed.length > 0 ? 1 : 0;
} finally {
  await server?.close();
  await supervisor?.stop();
  await rm(stateDir, { recursive: true, force: true });
  // 浏览器留着（登录态继续复用），下次直接接管
  setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref();
}
