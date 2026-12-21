/**
 * 手动真机多 tab 冒烟：两个 chatjimmy tab 作为两个平台，只测对话不测工具。
 * 运行：npm run smoke:jimmy:multi
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { loadPlatformConfigFile } from "../src/config.ts";
import { waitForCdp } from "../src/browser.ts";
import { TargetSupervisor } from "../src/targets.ts";
import { OpenAiServer } from "../src/server.ts";

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

function parseSseText(text: string): string {
  let content = "";
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const chunk = JSON.parse(line.slice(6)) as any;
    content += chunk.choices?.[0]?.delta?.content ?? "";
  }
  return content;
}

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const profile = await mkdtemp(join(tmpdir(), "webpilot-jimmy-multi-"));
const stateDir = await mkdtemp(join(tmpdir(), "webpilot-jimmy-multi-state-"));
const port = await freePort();
const cdpUrl = `http://127.0.0.1:${port}`;
const basePlatform = await loadPlatformConfigFile("platform.jimmy.json");
const platformA = {
  ...basePlatform,
  key: "jimmy-a",
  page_url_contains: "chatjimmy.ai/?slot=a",
};
const platformB = {
  ...basePlatform,
  key: "jimmy-b",
  page_url_contains: "chatjimmy.ai/?slot=b",
};
const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
  "--no-default-browser-check",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  "about:blank",
], { stdio: "ignore" });
let supervisor: TargetSupervisor | null = null;
let server: OpenAiServer | null = null;
try {
  await waitForCdp(cdpUrl);
  const browser = await chromium.connectOverCDP(cdpUrl);
  const ctx = browser.contexts()[0]!;
  const pageA = await ctx.newPage();
  const pageB = await ctx.newPage();
  await pageA.goto("https://chatjimmy.ai/?slot=a", { waitUntil: "domcontentloaded", timeout: 60000 });
  await pageB.goto("https://chatjimmy.ai/?slot=b", { waitUntil: "domcontentloaded", timeout: 60000 });
  await pageA.locator("textarea").first().waitFor({ state: "visible", timeout: 90000 });
  await pageB.locator("textarea").first().waitFor({ state: "visible", timeout: 90000 });
  console.log("PAGES:", pageA.url(), "|", pageB.url());

  supervisor = new TargetSupervisor({ cdpUrl, platforms: [platformA, platformB], stateDir, pollIntervalMs: 60_000 });
  await supervisor.start();
  const status = supervisor.status();
  console.log("TARGETS:", JSON.stringify(status.map((t) => ({ platform: t.platform, url: t.url }))));
  assert.equal(status.length, 2);
  assert.notEqual(status[0]!.id, status[1]!.id);

  server = new OpenAiServer({
    backend: {
      models: () => ["jimmy-a", "jimmy-b"],
      ask: (model, text) => supervisor!.chat(model, text),
    },
    port: 0,
  });
  const apiBase = await server.listen();
  console.log("API:", `${apiBase}/v1`);
  console.log("MODELS:", JSON.stringify(await (await fetch(`${apiBase}/v1/models`)).json()));

  // 并发请求两个平台（两个独立 tab）
  const startedAt = Date.now();
  const [resA, resB] = await Promise.all([
    fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "jimmy-a", messages: [{ role: "user", content: "多标签A：请只回复：甲" }] }),
    }),
    fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "jimmy-b", messages: [{ role: "user", content: "多标签B：请只回复：乙" }] }),
    }),
  ]);
  const bodyA = await resA.json() as any;
  const bodyB = await resB.json() as any;
  const contentA = bodyA.choices?.[0]?.message?.content ?? "";
  const contentB = bodyB.choices?.[0]?.message?.content ?? "";
  console.log("A:", resA.status, JSON.stringify(contentA));
  console.log("B:", resB.status, JSON.stringify(contentB));
  console.log("ELAPSED_MS:", Date.now() - startedAt);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  assert.ok(contentA.length > 0);
  assert.ok(contentB.length > 0);

  // 验证两个 tab 各自只收到自己的会话
  const textA = await pageA.evaluate(() => document.body.innerText || "");
  const textB = await pageB.evaluate(() => document.body.innerText || "");
  console.log("TAB_A_HAS_A:", textA.includes("多标签A"), "TAB_A_HAS_B:", textA.includes("多标签B"));
  console.log("TAB_B_HAS_B:", textB.includes("多标签B"), "TAB_B_HAS_A:", textB.includes("多标签A"));
  assert.ok(textA.includes("多标签A"));
  assert.ok(!textA.includes("多标签B"));
  assert.ok(textB.includes("多标签B"));
  assert.ok(!textB.includes("多标签A"));

  // 多轮：A 再发一轮，B 不受影响
  const resA2 = await fetch(`${apiBase}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jimmy-a", messages: [{ role: "user", content: "多标签A第二轮：请只回复：丙" }] }),
  });
  const bodyA2 = await resA2.json() as any;
  const contentA2 = bodyA2.choices?.[0]?.message?.content ?? "";
  console.log("A2:", resA2.status, JSON.stringify(contentA2));
  assert.equal(resA2.status, 200);
  assert.ok(contentA2.length > 0);
  const textA2 = await pageA.evaluate(() => document.body.innerText || "");
  const textB2 = await pageB.evaluate(() => document.body.innerText || "");
  assert.ok(textA2.includes("多标签A第二轮"));
  assert.ok(!textB2.includes("多标签A第二轮"));

  // SSE：B 走流式协议兼容输出
  const resB2 = await fetch(`${apiBase}/v1/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "jimmy-b",
      stream: true,
      messages: [{ role: "user", content: "多标签B流式：请只回复：丁" }],
    }),
  });
  const sse = await resB2.text();
  const sseContent = parseSseText(sse);
  console.log("B2_SSE:", resB2.status, JSON.stringify(sseContent), "DONE:", sse.includes("data: [DONE]"));
  assert.equal(resB2.status, 200);
  assert.ok(sseContent.length > 0);
  assert.ok(sse.includes("data: [DONE]"));

  const textB3 = await pageB.evaluate(() => document.body.innerText || "");
  const textA3 = await pageA.evaluate(() => document.body.innerText || "");
  assert.ok(textB3.includes("多标签B流式"));
  assert.ok(!textA3.includes("多标签B流式"));

  console.log("MULTI_TAB_OK");
} finally {
  await server?.close();
  await supervisor?.stop();
  chrome.kill("SIGKILL");
  await rm(profile, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
}
