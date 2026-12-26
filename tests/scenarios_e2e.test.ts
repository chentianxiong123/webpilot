/**
 * 离线 e2e 回归：把真机那套场景（`scripts/scenarios.ts`）在 mock 网页上整条跑一遍。
 *
 * 真 Chrome（headless）+ 真 HTTP + 真 OpenAI 协议 + 同一份场景定义，
 * 只是网页侧回答按 `scenario.script` 排队给出，所以不烧额度、可进 `npm test`。
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_PLATFORM, type ChatPlatformConfig } from "../src/config.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import { SCENARIOS, runScenarios } from "../scripts/scenarios.ts";
import { MockChatSite } from "./mock_chat_site.ts";
import { killChrome, removeDir } from "./tmp_cleanup.ts";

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
      // Chrome 还没起来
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

suite("e2e: 场景回归（mock 网页 + 真 Chrome + 真 HTTP）", async () => {
  const site = new MockChatSite();
  const base = await site.start();
  const stateDir = await mkdtemp(join(tmpdir(), "webpilot-scn-e2e-state-"));
  const profileDir = await mkdtemp(join(tmpdir(), "webpilot-scn-e2e-chrome-"));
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

    supervisor = new TargetSupervisor({ cdpUrl, platforms: [testPlatform(base)], stateDir });
    await supervisor.start();
    const current = supervisor;
    server = new OpenAiServer({
      allowOnlyPi: false,
      backend: { models: () => ["mock"], ask: (model, text) => current.chat(model, text) },
      port: 0,
    });
    const api = await server.listen();

    const results = await runScenarios({
      api,
      platform: "mock",
      reset: async () => {
        // mock 侧清会话：清 DOM 就够（不 reload）
        for (const page of current.pages()) {
          await page.evaluate(() => {
            const box = document.getElementById("messages");
            if (box) box.innerHTML = "";
          });
        }
      },
      pageText: async () => {
        const pages = current.pages();
        return pages.length > 0 ? await pages[0]!.evaluate(() => document.body.innerText || "") : "";
      },
    }, {
      log: () => undefined,
      before: (scenario) => {
        site.replies.length = 0;
        site.replies.push(...scenario.script);
        site.defaultReply = scenario.script.at(-1) ?? "已收到。";
      },
    });

    const failed = results.filter((item) => !item.ok);
    for (const item of results) console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name}${item.ok ? "" : `  → ${item.detail}`}`);
    assert.equal(results.length, SCENARIOS.length, "场景没有全部跑到");
    assert.deepEqual(failed, [], `失败场景: ${JSON.stringify(failed)}`);
  } finally {
    await server?.close();
    await supervisor?.stop();
    await site.stop();
    await killChrome(chrome);
    chrome = null;
    await removeDir(stateDir);
    await removeDir(profileDir);
  }
});
