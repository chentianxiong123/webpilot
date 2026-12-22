/**
 * 全链路 e2e（本地 mock 网页 + 真实 Chrome headless + 真实 OpenAI HTTP/SSE + 外部客户端模拟 pi 执行工具）：
 * webpilot 只做网关：网页工具块 → assistant tool_calls；外部客户端执行工具；
 * 下一次请求带 role=tool 结果 → webpilot 合并回灌网页 → 最终回答。
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_PLATFORM, type ChatPlatformConfig } from "../src/config.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import { MockChatSite } from "./mock_chat_site.ts";

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const suite = existsSync(CHROME) ? test : test.skip;

const tools = [
  {
    type: "function" as const,
    function: {
      name: "write",
      parameters: { properties: { path: { type: "string" as const }, content: { type: "string" as const } } },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "read",
      parameters: {
        properties: {
          path: { type: "string" as const },
          offset: { type: "integer" as const },
          limit: { type: "integer" as const },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "bash",
      parameters: { properties: { command: { type: "string" as const }, timeout: { type: "integer" as const } } },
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

function testPlatform(base: string): ChatPlatformConfig {
  return {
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
}

function parseSse(text: string): {
  role: boolean;
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  finishReasons: Array<string | null>;
  hasUsage: boolean;
  done: boolean;
} {
  let role = false;
  let content = "";
  let hasUsage = false;
  let done = false;
  const finishReasons: Array<string | null> = [];
  const calls: Array<{ id: string; name: string; arguments: string }> = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6);
    if (payload === "[DONE]") {
      done = true;
      continue;
    }
    const chunk = JSON.parse(payload) as any;
    if (chunk.usage) hasUsage = true;
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason !== undefined) finishReasons.push(choice.finish_reason);
    if (choice.delta?.role) role = true;
    if (typeof choice.delta?.content === "string") content += choice.delta.content;
    for (const delta of choice.delta?.tool_calls ?? []) {
      const index = delta.index ?? 0;
      if (!calls[index]) calls[index] = { id: "", name: "", arguments: "" };
      if (delta.id) calls[index]!.id += delta.id;
      if (delta.function?.name) calls[index]!.name += delta.function.name;
      if (delta.function?.arguments) calls[index]!.arguments += delta.function.arguments;
    }
  }
  return { role, content, toolCalls: calls, finishReasons, hasUsage, done };
}

suite("e2e: OpenAI HTTP 网关 → 网页多工具块 → 外部 pi 执行 → tool 回灌 → 最终回答", async () => {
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
      "好的，我记下了，下一轮把工具给我。",
      '```Write\n{"path":"proof.txt","content":"e2e-ok"}\n```\n\n```Read\n{"path":"proof.txt","limit":1}\n```',
      "最终回答：已写入并读取 e2e-ok",
    );
    console.log("[e2e] mock 网页已启动:", base);
    console.log("[e2e] 第 1 轮网页回复: 两个工具块 Write + Read");

    supervisor = new TargetSupervisor({ cdpUrl, platforms: [testPlatform(base)], stateDir });
    await supervisor.start();
    server = new OpenAiServer({
      backend: {
        models: () => ["mock"],
        ask: (model, text) => supervisor!.chat(model, text),
      },
      port: 0,
    });
    const apiBase = await server.listen();
    console.log("[e2e] OpenAI API 已启动:", `${apiBase}/v1`);

    // 第 1 次请求：网页输出两个工具块，API 返回 assistant tool_calls
    const res1 = await fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [{ role: "user", content: "请写文件并读取" }],
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json() as any;
    const assistant = body1.choices[0].message;
    console.log("[e2e] HTTP 返回 tool_calls:", JSON.stringify(assistant.tool_calls));
    assert.equal(body1.choices[0].finish_reason, "tool_calls");
    assert.equal(assistant.tool_calls.length, 2);
    assert.equal(assistant.tool_calls[0].function.name, "write");
    assert.equal(assistant.tool_calls[1].function.name, "read");
    assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { path: "proof.txt", content: "e2e-ok" });
    assert.deepEqual(JSON.parse(assistant.tool_calls[1].function.arguments), { path: "proof.txt", limit: 1 });
    // 外部客户端还没执行工具，webpilot 不能自己写文件
    assert.equal(existsSync(join(workdir, "proof.txt")), false);

    // 模拟 pi 在外部执行工具（Write / Read）
    const writeArgs = JSON.parse(assistant.tool_calls[0].function.arguments) as { path: string; content: string };
    await writeFile(join(workdir, writeArgs.path), writeArgs.content, "utf8");
    const readArgs = JSON.parse(assistant.tool_calls[1].function.arguments) as { path: string };
    const readResult = await readFile(join(workdir, readArgs.path), "utf8");
    const toolMessages = [
      { role: "tool", tool_call_id: assistant.tool_calls[0].id, content: `Successfully wrote to ${writeArgs.path}` },
      { role: "tool", tool_call_id: assistant.tool_calls[1].id, content: readResult },
    ];

    // 第 2 次请求：带 assistant tool_calls + role=tool 结果，webpilot 合并回灌网页
    const res2 = await fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [
          { role: "user", content: "请写文件并读取" },
          assistant,
          ...toolMessages,
        ],
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json() as any;
    console.log("[e2e] HTTP 最终回答:", body2.choices[0].message.content);
    assert.equal(body2.choices[0].finish_reason, "stop");
    assert.equal(body2.choices[0].message.content, "最终回答：已写入并读取 e2e-ok");
    assert.equal(await readFile(join(workdir, "proof.txt"), "utf8"), "e2e-ok");
    // 首轮背景提示 + 首轮工具清单 + 工具结果回灌 = 网页收到 3 次请求
    assert.equal(site.requests, 3);
    const status = supervisor.status()[0]!;
    assert.match(status.cid, /^c[0-9a-f]{8}$/);
    assert.equal(status.calls, 3);
    console.log("[e2e] 外部客户端写入 proof.txt =", await readFile(join(workdir, "proof.txt"), "utf8"));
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

suite("e2e: SSE 流式 tool_calls + 外部 Bash 执行 + SSE 最终回答", async () => {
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
      "好的，我记下了，下一轮把工具给我。",
      '```Bash\n{"command":"echo e2e-ok > proof.txt && cat proof.txt"}\n```',
      "最终回答：SSE 验证 e2e-ok",
    );
    supervisor = new TargetSupervisor({ cdpUrl, platforms: [testPlatform(base)], stateDir });
    await supervisor.start();
    server = new OpenAiServer({
      backend: {
        models: () => ["mock"],
        ask: (model, text) => supervisor!.chat(model, text),
      },
      port: 0,
    });
    const apiBase = await server.listen();

    // 第 1 次请求（SSE）：网页输出 Bash 工具块 → 流式 tool_calls
    const res1 = await fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        stream: true,
        stream_options: { include_usage: true },
        tools,
        messages: [{ role: "user", content: "用 bash 验证文件" }],
      }),
    });
    assert.equal(res1.status, 200);
    const sse1 = parseSse(await res1.text());
    console.log("[e2e-sse] 第 1 次流式 tool_calls:", JSON.stringify(sse1.toolCalls));
    assert.equal(sse1.role, true);
    assert.equal(sse1.toolCalls.length, 1);
    assert.equal(sse1.toolCalls[0]!.name, "bash");
    assert.deepEqual(JSON.parse(sse1.toolCalls[0]!.arguments), { command: "echo e2e-ok > proof.txt && cat proof.txt" });
    assert.ok(sse1.finishReasons.includes("tool_calls"));
    assert.equal(sse1.hasUsage, true);
    assert.equal(sse1.done, true);
    assert.equal(existsSync(join(workdir, "proof.txt")), false);

    // 模拟 pi 在外部执行 Bash
    const bashArgs = JSON.parse(sse1.toolCalls[0]!.arguments) as { command: string };
    const execResult = spawnSync("/bin/bash", ["-lc", bashArgs.command], { cwd: workdir, encoding: "utf8" });
    assert.equal(execResult.status, 0);
    const assistant = {
      role: "assistant",
      content: null,
      tool_calls: [{
        id: sse1.toolCalls[0]!.id,
        type: "function",
        function: { name: "Bash", arguments: sse1.toolCalls[0]!.arguments },
      }],
    };

    // 第 2 次请求（SSE）：回灌 tool 结果 → 最终回答流式
    const res2 = await fetch(`${apiBase}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        stream: true,
        stream_options: { include_usage: true },
        tools,
        messages: [
          { role: "user", content: "用 bash 验证文件" },
          assistant,
          { role: "tool", tool_call_id: sse1.toolCalls[0]!.id, content: execResult.stdout },
        ],
      }),
    });
    assert.equal(res2.status, 200);
    const sse2 = parseSse(await res2.text());
    console.log("[e2e-sse] 第 2 次流式最终回答:", sse2.content);
    assert.equal(sse2.content, "最终回答：SSE 验证 e2e-ok");
    assert.ok(sse2.finishReasons.includes("stop"));
    assert.equal(sse2.hasUsage, true);
    assert.equal(sse2.done, true);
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
