/**
 * 全链路 e2e（本地 mock 网页 + 真实 Chrome headless + 真实 OpenAI HTTP + 真实本地工具执行）：
 * HTTP /v1/chat/completions → TargetSupervisor → 网页聊天页 → 工具块解析 →
 * 本地执行器(Write/Read/Bash) → 结果回灌网页 → 最终回答 → HTTP/SSE 返回。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_PLATFORM, type ChatPlatformConfig } from "../src/config.ts";
import { DEFAULT_CONTEXT, runTool } from "../src/executor.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import { MockChatSite } from "./mock_chat_site.ts";

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const suite = existsSync(CHROME) ? test : test.skip;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForCdp(cdpUrl: string, base: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpUrl}/json/list`);
      if (res.ok) {
        const targets = await res.json() as Array<{ type?: string; url?: string }>;
        if (targets.some((target) => target.type === "page" && (target.url ?? "").startsWith(base))) return;
      }
    } catch {
      // Chrome 还没起来，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chrome CDP 或 mock 页面启动超时");
}

suite("e2e: OpenAI HTTP → mock 网页 → 工具块 → 本地写文件/读文件 → 回灌 → 最终回答", async () => {
  const site = new MockChatSite();
  const base = await site.start();
  const workdir = await mkdtemp(join(tmpdir(), "webpilot-e2e-work-"));
  const stateDir = await mkdtemp(join(tmpdir(), "webpilot-e2e-state-"));
  const profileDir = await mkdtemp(join(tmpdir(), "webpilot-e2e-chrome-"));
  const port = await freePort();
  const cdpUrl = `http://127.0.0.1:${port}`;
  let chrome: ChildProcess | null = null;
  let supervisor: TargetSupervisor | null = null;
  let server: OpenAiServer | null = null;

  const platform: ChatPlatformConfig = {
    ...DEFAULT_PLATFORM,
    key: "mock",
    url: `${base}/`,
    page_url_contains: base,
    ready_selector: "#input",
    input_selector: "#input",
    send_selector: "#send-btn",
    message_selector: ".ai-msg",
    assistant_selector: ".ai-msg",
    user_selector: ".user-msg",
    generating_selector: "#loading",
    conversation_mode: "url",
    conversation_id_pattern: "/chat/([a-f0-9]+)",
    conversation_url_fmt: "{base}/chat/{id}",
    stable_rounds: 2,
    poll_ms: 20,
    answer_timeout_ms: 15_000,
  };

  try {
    chrome = spawn(CHROME, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      `${base}/`,
    ], { stdio: "ignore" });
    await waitForCdp(cdpUrl, base);

    // 第 1 轮：网页模型返回两个工具块；第 2 轮：工具结果回灌后返回最终回答。
    site.replies.push(
      "工具 Write\npath=proof.txt\ncontent=e2e-ok\n\n工具 Read\npath=proof.txt",
      "最终回答：已写入并读取 e2e-ok",
    );
    console.log("[e2e] mock 网页已启动:", base);
    console.log("[e2e] 第 1 轮网页回复: 两个工具块 Write + Read");

    supervisor = new TargetSupervisor({
      cdpUrl,
      platforms: [platform],
      stateDir,
      agent: {
        execute: (name, args) => runTool(name, args, { ...DEFAULT_CONTEXT, workdir }),
      },
      pollIntervalMs: 60_000,
    });
    await supervisor.start();
    server = new OpenAiServer({
      backend: {
        models: () => ["mock"],
        prompt: (model, text) => supervisor!.prompt(model, text),
      },
      port: 0,
    });
    const apiBase = await server.listen();
    console.log("[e2e] OpenAI API 已启动:", `${apiBase}/v1`);

    const res = await fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "请写文件并读取" }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    const answer = body.choices[0].message.content as string;
    console.log("[e2e] HTTP 最终回答:", answer);

    assert.equal(answer, "最终回答：已写入并读取 e2e-ok");
    assert.equal(await readFile(join(workdir, "proof.txt"), "utf8"), "e2e-ok");
    // 初始用户消息 + 工具结果回灌 = 网页收到 2 次请求
    assert.equal(site.requests, 2);
    assert.equal(body.object, "chat.completion");
    const status = supervisor.status()[0]!;
    assert.match(status.cid, /^c[0-9a-f]{8}$/);
    assert.equal(status.calls, 1);
    console.log("[e2e] 本地文件 proof.txt =", await readFile(join(workdir, "proof.txt"), "utf8"));
    console.log("[e2e] supervisor 状态:", JSON.stringify({ cid: status.cid, calls: status.calls, busy: status.busy }));
    console.log("[e2e] mock 网页收到请求数:", site.requests);
  } finally {
    await server?.close();
    await supervisor?.stop();
    if (chrome) {
      chrome.kill("SIGKILL");
      chrome = null;
    }
    await site.stop();
    await rm(workdir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  }
});

suite("e2e: SSE 流式返回 + 本地 Bash 执行结果回灌", async () => {
  const site = new MockChatSite();
  const base = await site.start();
  const workdir = await mkdtemp(join(tmpdir(), "webpilot-e2e-sse-work-"));
  const stateDir = await mkdtemp(join(tmpdir(), "webpilot-e2e-sse-state-"));
  const profileDir = await mkdtemp(join(tmpdir(), "webpilot-e2e-sse-chrome-"));
  const port = await freePort();
  const cdpUrl = `http://127.0.0.1:${port}`;
  let chrome: ChildProcess | null = null;
  let supervisor: TargetSupervisor | null = null;
  let server: OpenAiServer | null = null;

  try {
    chrome = spawn(CHROME, [
      "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      `${base}/`,
    ], { stdio: "ignore" });
    await waitForCdp(cdpUrl, base);

    site.replies.push(
      "工具 Bash\ncommand=echo e2e-ok > proof.txt && cat proof.txt",
      "最终回答：SSE 验证 e2e-ok",
    );

    const platform: ChatPlatformConfig = {
      ...DEFAULT_PLATFORM,
      key: "mock",
      url: `${base}/`,
      page_url_contains: base,
      ready_selector: "#input",
      input_selector: "#input",
      send_selector: "#send-btn",
      message_selector: ".ai-msg",
      assistant_selector: ".ai-msg",
      user_selector: ".user-msg",
      generating_selector: "#loading",
      conversation_mode: "url",
      conversation_id_pattern: "/chat/([a-f0-9]+)",
      conversation_url_fmt: "{base}/chat/{id}",
      stable_rounds: 2,
      poll_ms: 20,
      answer_timeout_ms: 15_000,
    };

    supervisor = new TargetSupervisor({
      cdpUrl,
      platforms: [platform],
      stateDir,
      agent: { execute: (name, args) => runTool(name, args, { ...DEFAULT_CONTEXT, workdir }) },
      pollIntervalMs: 60_000,
    });
    await supervisor.start();
    server = new OpenAiServer({
      backend: {
        models: () => ["mock"],
        prompt: (model, text) => supervisor!.prompt(model, text),
      },
      port: 0,
    });
    const apiBase = await server.listen();

    const res = await fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "用 bash 验证文件" }],
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    console.log("[e2e-sse] 流式响应片段:", text.split("\n").filter((line) => line.startsWith("data:")).slice(0, 6).join(" | "));
    assert.match(text, /chat\.completion\.chunk/);
    assert.match(text, /SSE 验证 e2e-ok/);
    assert.match(text, /"usage":\{/);
    assert.match(text, /data: \[DONE\]/);
    assert.equal(await readFile(join(workdir, "proof.txt"), "utf8"), "e2e-ok\n");
  } finally {
    await server?.close();
    await supervisor?.stop();
    if (chrome) {
      chrome.kill("SIGKILL");
      chrome = null;
    }
    await site.stop();
    await rm(workdir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  }
});
