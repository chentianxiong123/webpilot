/**
 * 手动真机冒烟：New API playground（真实网页 + 真实模型）跑完整工具闭环。
 * 运行：npm run smoke:newapi
 * 需要本机 New API（默认 http://192.168.31.213:3000），不进 npm test。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { waitForCdp } from "../src/browser.ts";
import { ensurePlayground, selectModel } from "./newapi_page.ts";
import { loadPlatformConfigFile } from "../src/config.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import type { ToolDefinition } from "../src/tool_format.ts";

const run = promisify(execFile);
const SITE = process.env.NEWAPI_URL ?? "http://192.168.31.213:3000/playground";
const MODEL = process.env.NEWAPI_MODEL ?? "agnes/agnes-3.0-flash";

const TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "bash",
      description: "执行 shell 命令并返回输出",
      parameters: { properties: { command: { type: "string" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "read",
      description: "读取文本文件",
      parameters: { properties: { path: { type: "string" } } },
    },
  },
];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// 复用固定 profile：New API 登录有限速，每次新建 profile 都会重复登录。
const profile = process.env.NEWAPI_PROFILE ?? join(tmpdir(), "webpilot-newapi-profile");
await mkdir(profile, { recursive: true });
const stateDir = await mkdtemp(join(tmpdir(), "webpilot-newapi-state-"));
const port = await freePort();
const cdpUrl = `http://127.0.0.1:${port}`;
const platform = await loadPlatformConfigFile("platform.newapi.json");
let supervisor: TargetSupervisor | null = null;
let server: OpenAiServer | null = null;
let page: import("playwright").Page | null = null;
// 一个 Chrome 实例同时用于登录和 CDP 复用（避免 profile 锁与多实例抢登录态）。
const ctx = await chromium.launchPersistentContext(profile, {
  headless: true,
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  viewport: { width: 1440, height: 1000 },
  args: ["--no-sandbox", `--remote-debugging-port=${port}`],
});
try {
  await waitForCdp(cdpUrl);
  // 登录（profile 复用；登录态由 New API 自身负责，webpilot 不碰账号）
  page = ctx.pages()[0] ?? await ctx.newPage();
  await page.goto(SITE, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await ensurePlayground(page);
  await selectModel(page, MODEL);
  console.log("PAGE:", page.url());
  console.log("MODEL:", MODEL);

  supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform], stateDir, pollIntervalMs: 60_000 });
  await supervisor.start();
  console.log("TARGETS:", JSON.stringify(supervisor.status().map((t) => ({ platform: t.platform, url: t.url }))));

  server = new OpenAiServer({
    backend: { models: () => [platform.key], ask: (model, text) => supervisor!.chat(model, text) },
    port: 0,
  });
  const apiBase = await server.listen();
  console.log("API:", `${apiBase}/v1`);

  // 第 1 轮：要求模型用工具块查当前目录文件
  const first = await fetch(`${apiBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: platform.key,
      tools: TOOLS,
      messages: [{ role: "user", content: "用 bash 工具执行命令 uname -s，只输出工具调用，不要解释。" }],
    }),
  });
  const firstBody = await first.json() as any;
  console.log("TURN1_STATUS:", first.status);
  if (!first.ok) {
    console.log("TURN1_ERROR:", JSON.stringify(firstBody));
    console.log("DIAG:", JSON.stringify(await page!.evaluate(() => ({
      url: location.href,
      textareaValue: (document.querySelector('textarea[name="message"]') as HTMLTextAreaElement | null)?.value ?? null,
      userCount: document.querySelectorAll(".is-user").length,
      assistantCount: document.querySelectorAll(".is-assistant").length,
      answers: Array.from(document.querySelectorAll(".is-assistant div.size-full.min-w-0.text-pretty")).map((e) => ((e as HTMLElement).innerText || "").slice(0, 120)),
      stopBtn: !!document.querySelector('button[class*="border-destructive"]'),
      submitCount: document.querySelectorAll('button[type="submit"]').length,
      bodyTail: (document.body.innerText || "").slice(-600),
    })), null, 2));
    await page!.screenshot({ path: "/tmp/newapi_fail.png" });
  }
  console.log("TURN1:", JSON.stringify(firstBody.choices?.[0], null, 2));
  const calls = firstBody.choices?.[0]?.message?.tool_calls ?? [];
  assert.ok(calls.length > 0, "第 1 轮必须返回 tool_calls");
  assert.equal(firstBody.choices[0].finish_reason, "tool_calls");

  // 本地执行工具（模拟 pi），把结果回灌
  const toolResults = [];
  for (const call of calls) {
    const args = JSON.parse(call.function.arguments) as Record<string, string>;
    console.log("TOOL:", call.function.name, JSON.stringify(args));
    if (call.function.name === "bash") {
      const { stdout, stderr } = await run("bash", ["-lc", args.command ?? ""]);
      toolResults.push({ id: call.id, content: `${stdout}${stderr}`.trim() });
    } else {
      const { stdout } = await run("cat", [args.path ?? ""]);
      toolResults.push({ id: call.id, content: stdout.trim() });
    }
  }
  console.log("TOOL_RESULTS:", JSON.stringify(toolResults));

  const second = await fetch(`${apiBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: platform.key,
      tools: TOOLS,
      messages: [
        { role: "user", content: "用 bash 工具执行命令 uname -s，只输出工具调用，不要解释。" },
        firstBody.choices[0].message,
        ...toolResults.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.content })),
      ],
    }),
  });
  const secondBody = await second.json() as any;
  console.log("TURN2_STATUS:", second.status);
  console.log("TURN2:", JSON.stringify(secondBody.choices?.[0], null, 2));
  const answer = secondBody.choices?.[0]?.message?.content ?? "";
  assert.equal(second.status, 200);
  assert.ok(String(answer).length > 0, "第 2 轮必须有最终文本");
  console.log("TOOL_LOOP_OK");
} finally {
  await server?.close();
  await supervisor?.stop();
  await ctx.close().catch(() => undefined);
  // profile 保留（登录态复用）；stateDir 是临时调度状态，用完删。
  await rm(stateDir, { recursive: true, force: true });
}
