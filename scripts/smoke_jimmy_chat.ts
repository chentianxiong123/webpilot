/**
 * 手动真机冒烟：chatjimmy.ai 只测对话，不测工具。
 * 运行：npm run smoke:jimmy
 * 需要外网；不进入 npm test（全部单测仍离线 mock）。
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

async function waitPage(cdpUrl: string, host: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${cdpUrl}/json/list`);
      const targets = await res.json() as Array<{ type?: string; url?: string }>;
      if (targets.some((t) => t.type === "page" && (t.url ?? "").includes(host))) return;
    } catch {
      // wait
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("等待 chatjimmy 页面超时");
}

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const profile = await mkdtemp(join(tmpdir(), "webpilot-jimmy-smoke-"));
const stateDir = await mkdtemp(join(tmpdir(), "webpilot-jimmy-state-"));
const port = await freePort();
const cdpUrl = `http://127.0.0.1:${port}`;
const platform = await loadPlatformConfigFile("platform.jimmy.json");
const chrome = spawn(CHROME, [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run",
  "--no-default-browser-check",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profile}`,
  "https://chatjimmy.ai/",
], { stdio: "ignore" });
let supervisor: TargetSupervisor | null = null;
let server: OpenAiServer | null = null;
try {
  await waitForCdp(cdpUrl);
  await waitPage(cdpUrl, "chatjimmy.ai");
  supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform], stateDir, pollIntervalMs: 60_000 });
  await supervisor.start();
  server = new OpenAiServer({
    backend: {
      models: () => ["jimmy"],
      ask: (model, text) => supervisor!.chat(model, text),
    },
    port: 0,
  });
  const apiBase = await server.listen();
  console.log("API:", `${apiBase}/v1`);
  console.log("MODELS:", JSON.stringify(await (await fetch(`${apiBase}/v1/models`)).json()));

  const plain = await fetch(`${apiBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jimmy", messages: [{ role: "user", content: "你好，请只回复：你好" }] }),
  });
  console.log("JSON STATUS:", plain.status);
  console.log("JSON RESPONSE:", JSON.stringify(await plain.json(), null, 2));

  const streamed = await fetch(`${apiBase}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "jimmy",
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "请只回复：收到" }],
    }),
  });
  const sse = await streamed.text();
  console.log("SSE STATUS:", streamed.status);
  console.log("SSE CONTENT:", sse.split("\n").filter((l) => l.startsWith("data: ") && l !== "data: [DONE]").map((l) => JSON.parse(l.slice(6))).map((c: any) => c.choices?.[0]?.delta?.content ?? "").join(""));
  console.log("SSE DONE:", sse.includes("data: [DONE]"));
} finally {
  await server?.close();
  await supervisor?.stop();
  chrome.kill("SIGKILL");
  await rm(profile, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
}
