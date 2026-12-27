import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import test, { after, before } from "node:test";
import { chromium, type Page } from "playwright";
import { CdpSession } from "../src/browser.ts";
import { PlaywrightChatPage, trajectoryStart } from "../src/chatpage.ts";
import { COMPACTION_PROMPT } from "../src/compaction_guard.ts";
import { DEFAULT_PLATFORM, type ChatPlatformConfig } from "../src/config.ts";
import { BrowserError, CaptchaError, LoginExpiredError, SelectorError, SessionLostError, WebPilotError } from "../src/errors.ts";
import { SessionPool } from "../src/sessions.ts";
import { TargetSupervisor } from "../src/targets.ts";
import { MockChatSite } from "./mock_chat_site.ts";
import { estimateTokens } from "../src/usage.ts";

const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";
const hasChrome = existsSync(CHROME);
const suite = hasChrome ? test : test.skip;

let site: MockChatSite;
let base = "";
let chrome: ChildProcess | null = null;
let userDataDir = "";
let cdpUrl = "";
let cdp: CdpSession | null = null;
let page: Page;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitForCdp(url: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/json/version`);
      if (response.ok) return;
    } catch {
      // Chrome 还没起来，继续等
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chrome CDP 启动超时");
}

function platform(overrides: Partial<ChatPlatformConfig> = {}): ChatPlatformConfig {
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
    sidebar_item_selector: ".session-item",
    sidebar_active_selector: ".session-item.active",
    clear_button_selector: "#clear-btn",
    clear_confirm_selector: '[role="alertdialog"]',
    // 上传能力（老项目 upload: {} 那套）：mock 站点收 .txt 文档 + 图片
    upload: {
      doc_accept: [".txt", ".md"],
      image_accept: [".png", ".jpg", ".jpeg", ".webp"],
      mixed_allowed: true,
    },
    clear_confirm_text: "清空",
    stable_rounds: 2,
    poll_ms: 20,
    answer_timeout_ms: 10_000,
    ...overrides,
  };
}

before(async () => {
  if (!hasChrome) return;
  site = new MockChatSite();
  base = await site.start();
  userDataDir = await mkdtemp(join(tmpdir(), "webpilot-chrome-"));
  const port = await freePort();
  cdpUrl = `http://127.0.0.1:${port}`;
  chrome = spawn(CHROME, [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank",
  ], { stdio: "ignore" });
  await waitForCdp(cdpUrl);
  cdp = new CdpSession(cdpUrl);
  await cdp.connect();
  page = await cdp.getContext().newPage();
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
});

after(async () => {
  if (!hasChrome) return;
  cdp?.disconnect();
  await site?.stop();
  if (chrome) {
    chrome.kill("SIGKILL");
    chrome = null;
    // 等它真死：立刻删目录会和 Chrome 还在写的 Cache 抢，报 ENOTEMPTY（偶发，跑过几次才现）
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  // maxRetries 兜住残留的 cache 目录竞争：偶发 ENOTEMPTY 不该让整个文件判失败
  if (userDataDir) await rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

suite("browser: 只连接现有 tab，缺页面明确报错且不新开", async () => {
  const beforeCount = cdp!.pages().length;
  const found = cdp!.findPage(base);
  assert.equal(found, page);
  assert.equal(cdp!.pages().length, beforeCount);
  assert.throws(() => cdp!.findPage("https://not-open.example"), BrowserError);
  assert.equal(cdp!.pages().length, beforeCount);
});

suite("browser: 输入、等待流式回答完成", async () => {
  site.defaultReply = "第一轮回答";
  const chat = new PlaywrightChatPage(page, platform());
  await chat.waitReady();
  await chat.send("你好");
  const answer = await chat.waitAnswer("你好");
  assert.equal(answer, "第一轮回答");
  assert.match(await chat.currentCid(), /^c[0-9a-f]{8}$/);
});

suite("browser: 回答气泡里的思考/引用节点按 exclude_selectors 剔掉", async () => {
  // 老项目 mock 的两个场景：回答区里混着「思考过程」和「引用 N 篇」。
  // deepseek/doubao 的真实配置里就是靠 exclude_selectors 把它们剔掉。
  site.thinking = true;
  site.sources = true;
  site.defaultReply = "干净回答";
  try {
    const clean = new PlaywrightChatPage(page, platform({ exclude_selectors: [".thinking-block", ".sources-trigger"] }));
    await clean.waitReady();
    await clean.send("带思考的问题");
    assert.equal(await clean.waitAnswer("带思考的问题"), "干净回答", "思考过程和引用都要剔掉");

    // 不配 exclude 就一定会带上：证明这套机制真在干活，不是 mock 里没数据
    const dirty = new PlaywrightChatPage(page, platform());
    await dirty.waitReady();
    await dirty.send("再来一次");
    const withJunk = await dirty.waitAnswer("再来一次");
    assert.match(withJunk, /思考过程/, "不剔就会带出来");
    assert.match(withJunk, /引用 3 篇/, "不剔就会带出来");
  } finally {
    site.thinking = false;
    site.sources = false;
  }
});

suite("browser: newConversation 点清空 + 弹窗确认，气泡归零（不 reload）", async () => {
  site.defaultReply = "清空前";
  const chat = new PlaywrightChatPage(page, platform());
  await chat.waitReady();
  await chat.send("清空前的问题");
  await chat.waitAnswer("清空前的问题");
  const urlBefore = page.url();
  await chat.newConversation();
  const left = await page.evaluate(() => document.querySelectorAll(".ai-msg").length + document.querySelectorAll(".user-msg").length);
  assert.equal(left, 0, "气泡要清干净");
  assert.equal(page.url(), urlBefore, "清空不许 reload（会触发 refresh token 轮换）");
  // 再清一次是空操作，不许抛错
  await chat.newConversation();
});

suite("browser: newConversation 弹窗已经开着也能清（不重复点按钮）", async () => {
  site.defaultReply = "开着弹窗";
  const chat = new PlaywrightChatPage(page, platform());
  await chat.waitReady();
  await chat.send("开着弹窗的问题");
  await chat.waitAnswer("开着弹窗的问题");
  await page.click("#clear-btn");
  await page.waitForSelector('[role="alertdialog"]', { state: "visible" });
  await chat.newConversation();
  const left = await page.evaluate(() => document.querySelectorAll(".ai-msg").length);
  assert.equal(left, 0);
});

suite("browser: 没配 clear_confirm_selector → 只点清空、不等弹窗（商汤那种没有确认弹窗的站）", async () => {
  const cfg = platform();
  delete (cfg as { clear_confirm_selector?: string }).clear_confirm_selector;
  const chat = new PlaywrightChatPage(page, cfg);
  await chat.waitReady();
  site.defaultReply = "没配置也要能发";
  await chat.send("没配置的时候");
  await chat.waitAnswer("没配置的时候");
  // mock 站点的清空按钮会弹确认框；我们不点确认 → 气泡不会归零 → 明确报错（不静默成功）
  await assert.rejects(() => chat.newConversation(), (error: unknown) => {
    assert.ok(error instanceof BrowserError, `应该是 BrowserError，实际 ${String(error)}`);
    assert.match((error as Error).message, /清空会话失败/);
    return true;
  });
});

suite("browser: URL 续接恢复历史并继续同一会话", async () => {
  site.defaultReply = "续接前";
  const chat = new PlaywrightChatPage(page, platform());
  await chat.send("会话一");
  const first = await chat.waitAnswer("会话一");
  const cid = await chat.currentCid();
  assert.equal(first, "续接前");
  assert.ok(cid);

  site.defaultReply = "续接后";
  await chat.resume(cid);
  assert.equal(await chat.currentCid(), cid);
  await chat.send("会话二");
  assert.equal(await chat.waitAnswer("会话二"), "续接后");
  assert.equal(await chat.currentCid(), cid);
});

suite("browser: 标题模式续接（侧边栏点击）", async () => {
  site.defaultReply = "标题模式回答";
  const titleConfig = platform({ conversation_mode: "title" });
  const chat = new PlaywrightChatPage(page, titleConfig);
  await chat.send("标题会话");
  assert.equal(await chat.waitAnswer("标题会话"), "标题模式回答");
  const cid = await chat.currentCid();
  assert.ok(cid.length > 0);
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await chat.waitReady();
  await chat.resume(cid);
  assert.ok((await chat.currentCid()).startsWith(cid.slice(0, 10)));
});

suite("browser: 找不到续接会话抛 SessionLostError", async () => {
  const chat = new PlaywrightChatPage(page, platform());
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await chat.waitReady();
  await assert.rejects(() => chat.resume("deadbeef"), SessionLostError);
});

suite("browser: 验证码明确抛 CaptchaError", async () => {
  await page.goto(`${base}/captcha`, { waitUntil: "domcontentloaded" });
  const chat = new PlaywrightChatPage(page, platform());
  await assert.rejects(() => chat.send("验证码测试"), CaptchaError);
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
});

suite("browser: 网页回答原样保留，多工具块交给外部解析", async () => {
  site.replies.length = 0;
  site.replies.push('```Write\n{"path":"a.txt","content":"hi"}\n```\n\n```Read\n{"path":"b.txt"}\n```');
  const chat = new PlaywrightChatPage(page, platform());
  await chat.send("请写并读");
  const answer = await chat.waitAnswer("请写并读");
  assert.match(answer, /```Write/);
  assert.match(answer, /```Read/);
  const { parseToolBlocks } = await import("../src/tool_format.ts");
  const parsed = parseToolBlocks(answer, [
    { type: "function", function: { name: "Write" } },
    { type: "function", function: { name: "Read" } },
  ]);
  assert.deepEqual(parsed.calls.map((c) => c.name), ["Write", "Read"]);
});

suite("browser: 会话池按平台独立持久化", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-state-"));
  try {
    const pool = new SessionPool(dir);
    await pool.begin("mock", { cid: "c00000001", url: `${base}/chat/c00000001` });
    await pool.markSetup("mock", { identity: true });
    await pool.recordTurn("mock", { cid: "c00000001", url: `${base}/chat/c00000001`, sent: "问", answer: "答" });
    const loaded = await pool.get("mock");
    assert.equal(loaded?.cid, "c00000001");
    assert.equal(loaded?.calls, 1);
    assert.deepEqual(loaded?.setup, { identity: true, tools: false });
    assert.equal(await new SessionPool(dir).get("other"), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

suite("browser: TargetSupervisor 发现现有 tab，同平台整轮串行", async () => {
  site.replies.length = 0;
  site.defaultReply = "串行回答";
  site.active = 0;
  site.maxActive = 0;
  site.delayMs = 50;
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-"));
  const supervisor = new TargetSupervisor({
    cdpUrl,
    platforms: [platform()],
    stateDir: dir,
    pollIntervalMs: 60_000,
  });
  try {
    await supervisor.start();
    assert.deepEqual(supervisor.missingTargets(), []);
    const [a, b] = await Promise.all([
      supervisor.chat("mock", "串行一"),
      supervisor.chat("mock", "串行二"),
    ]);
    assert.equal(a.answer, "串行回答");
    assert.equal(b.answer, "串行回答");
    assert.equal(site.maxActive, 1);
    const status = supervisor.status();
    assert.equal(status.length, 1);
    assert.match(status[0]!.cid, /^c[0-9a-f]{8}$/);
    assert.equal(status[0]!.calls, 2);
    await supervisor.stop();
    const restarted = new TargetSupervisor({
      cdpUrl,
      platforms: [platform()],
      stateDir: dir,
        pollIntervalMs: 60_000,
    });
    await restarted.start();
    try {
      const restored = restarted.status()[0]!;
      assert.equal(restored.cid, status[0]!.cid);
      assert.equal(restored.calls, 2);
    } finally {
      await restarted.stop();
    }
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
    site.delayMs = 20;
  }
});

suite("browser: TargetSupervisor 缺 tab 明确记录，不新开", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-"));
  const missing = platform({ key: "absent", page_url_contains: "https://absent.example" });
  const supervisor = new TargetSupervisor({
    cdpUrl,
    platforms: [missing],
    stateDir: dir,
    pollIntervalMs: 60_000,
    autoOpenTabs: false, // 本用例只验「不新开」；自动开另有专门用例
  });
  try {
    const before = cdp!.pages().length;
    await supervisor.start();
    assert.deepEqual(supervisor.missingTargets(), ["absent"]);
    assert.equal(supervisor.status().length, 0);
    assert.equal(cdp!.pages().length, before);
    await assert.rejects(() => supervisor.chat("absent", "x"), BrowserError);
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("browser: 网页 URL 跳转后 reconcile 不重建运行时、不丢 busy", async () => {
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  site.replies.length = 0;
  site.defaultReply = "慢回答";
  site.delayMs = 300;
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-reconcile-"));
  const supervisor = new TargetSupervisor({
    cdpUrl,
    platforms: [platform()],
    stateDir: dir,
    pollIntervalMs: 60_000,
  });
  try {
    await supervisor.start();
    const pending = supervisor.chat("mock", "慢任务");
    const deadline = Date.now() + 10_000;
    // 等「正在忙 且 URL 已跳到会话页」：mock 是收到回复后才 pushState，
    // 所以这段窗口就是「慢任务进行中」，正是要抓的时刻。
    while (Date.now() < deadline) {
      const current = supervisor.status()[0];
      if (current?.busy && current.url.includes("/chat/")) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(supervisor.status()[0]!.busy, true);
    await supervisor.reconcile();
    const after = supervisor.status();
    assert.equal(after.length, 1);
    assert.equal(after[0]!.busy, true);
    assert.ok(after[0]!.url.includes("/chat/"), `URL 应该已经跳到会话页：${after[0]!.url}`);
    assert.equal((await pending).answer, "慢回答");
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
    site.delayMs = 20;
  }
});

suite("browser: 事件驱动 reconcile：开/关 tab 自动发现与丢弃，无需轮询", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-close-"));
  const slotUrl = `${base}/?slot=reconcile`;
  site.seedSession("abc12345", [
    { role: "user", text: "上一轮的旧问题" },
    { role: "assistant", text: "上一轮的旧回答" },
  ]);
  await new SessionPool(dir).begin("mock", { cid: "abc12345", url: `${base}/chat/abc12345`, calls: 7 });
  const supervisor = new TargetSupervisor({
    cdpUrl,
    platforms: [platform({ page_url_contains: "?slot=reconcile" })],
    stateDir: dir,
    autoResume: false, // 本用例只测 tab 事件；续接另有专门用例
    autoOpenTabs: false, // 同上：本用例手工开 tab
  });
  const waitFor = async (predicate: () => boolean, ms = 2_000): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return predicate();
  };
  let extra: Page | null = null;
  try {
    await supervisor.start();
    assert.equal(supervisor.status().length, 0);
    assert.deepEqual(supervisor.missingTargets(), ["mock"]);

    // 新开 tab → context 的 page 事件触发 reconcile（不手工调）
    extra = await cdp!.getContext().newPage();
    await extra.goto(slotUrl, { waitUntil: "domcontentloaded" });
    assert.ok(await waitFor(() => supervisor.status().length === 1), "新开 tab 未被自动发现");
    assert.equal(supervisor.status()[0]!.cid, "abc12345");
    assert.equal(supervisor.status()[0]!.calls, 7);
    assert.deepEqual(supervisor.missingTargets(), []);

    // 关 tab → close 事件触发 reconcile，记缺 tab，不新开
    const countBefore = cdp!.pages().length;
    await extra.close();
    extra = null;
    assert.ok(await waitFor(() => supervisor.status().length === 0), "关 tab 后运行时未移除");
    assert.deepEqual(supervisor.missingTargets(), ["mock"]);
    await assert.rejects(() => supervisor.chat("mock", "x"), BrowserError);
    assert.equal(cdp!.pages().length, countBefore - 1);

    // 再开一个 tab → 自动恢复，续接状态仍在
    const reopened = await cdp!.getContext().newPage();
    await reopened.goto(slotUrl, { waitUntil: "domcontentloaded" });
    try {
      assert.ok(await waitFor(() => supervisor.status().length === 1), "重开 tab 未被自动发现");
      assert.equal(supervisor.status()[0]!.cid, "abc12345");
      assert.deepEqual(supervisor.missingTargets(), []);
    } finally {
      await reopened.close();
    }
  } finally {
    if (extra && !extra.isClosed()) await extra.close();
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("browser: 自动续接：tab 停在首页时回到状态里的会话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-resume-"));
  site.seedSession("abc12345", [
    { role: "user", text: "上一轮的旧问题" },
    { role: "assistant", text: "上一轮的旧回答" },
  ]);
  await new SessionPool(dir).begin("mock", { cid: "abc12345", url: `${base}/chat/abc12345` });
  const tab = await cdp!.getContext().newPage();
  await tab.goto(`${base}/?slot=resume`, { waitUntil: "domcontentloaded" });
  const supervisor = new TargetSupervisor({
    cdpUrl,
    // 用带 query 的会话 URL，导航后 tab 仍然只被这个平台匹配（mock 的 pages 顺序不可依赖）
    platforms: [platform({ page_url_contains: "?slot=resume", conversation_url_fmt: "{base}/chat/{id}?slot=resume" })],
    stateDir: dir,
  });
  try {
    await supervisor.start();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (supervisor.status().some((item) => item.url.includes("/chat/abc12345"))) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const resumed = supervisor.status().find((item) => item.url.includes("/chat/abc12345"));
    assert.ok(resumed, `没有自动续接：${JSON.stringify(supervisor.status())}`);
    assert.equal(resumed.cid, "abc12345");
    assert.equal(resumed.warn, "");
    assert.equal(tab.url().includes("/chat/abc12345"), true);
  } finally {
    await supervisor.stop();
    await tab.close();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("browser: 续接失败（会话已不存在）→ 清掉失效 cid 并记 warn，不静默复用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-stale-"));
  const store = new SessionPool(dir);
  await store.begin("mock", { cid: "deadbeef", url: `${base}/chat/deadbeef` });
  const slotUrl = `${base}/?slot=stale`;
  const tab = await cdp!.getContext().newPage();
  await tab.goto(slotUrl, { waitUntil: "domcontentloaded" });
  const supervisor = new TargetSupervisor({
    cdpUrl,
    platforms: [platform({ page_url_contains: "?slot=stale", conversation_url_fmt: "{base}/chat/{id}?slot=stale" })],
    stateDir: dir,
  });
  try {
    await supervisor.start();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const current = supervisor.status()[0];
      if (current && current.warn !== "") break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const current = supervisor.status()[0]!;
    assert.match(current.warn, /续接 deadbeef 失败/);
    assert.equal(current.cid, "");
    assert.equal(await store.get("mock"), null, "续接失败要清掉这个平台的会话记录");
  } finally {
    await supervisor.stop();
    await tab.close();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("browser: selector 候选/输入兜底/登录态/拖拽上传/完成文本", async () => {
  site.loggedIn = true;
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  const cfg = platform({
    ready_selector: ["#missing-ready", "#input"],
    input_selector: ["#missing-input", "#input"],
    logged_in_selector: ["#missing-login", "#logged-in"],
    logged_out_selector: "#logged-out",
    pick_largest_input: true,
  });
  const chat = new PlaywrightChatPage(page, cfg);
  await chat.waitReady();
  assert.equal(await chat.checkLoggedIn(), true);
  await chat.ensureLoggedIn();
  site.defaultReply = "候选回答";
  await chat.send("候选输入");
  assert.equal(await chat.waitAnswer("候选输入"), "候选回答");

  // 拖拽上传：第一次、第二次（第二次会先清掉旧附件卡）
  await chat.uploadPayloads([{ name: "a.txt", buffer: Buffer.from("hello"), mimeType: "text/plain" }]);
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __uploaded: string[] }).__uploaded), ["a.txt"]);
  await chat.uploadPayload("b.txt", Buffer.from("bbb"));
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __uploaded: string[] }).__uploaded), ["b.txt"]);
  // 图片走图片口（原名直传，不改名）
  await chat.uploadImages([{ name: "shot.png", buffer: Buffer.from("png-bytes"), mimeType: "image/png" }]);
  assert.deepEqual(await page.evaluate(() => (window as unknown as { __uploaded: string[] }).__uploaded), ["shot.png"]);
  // 图片口白名单不收的后缀 → 明确报错（不静默跳过）
  await assert.rejects(
    () => chat.uploadImages([{ name: "x.gif", buffer: Buffer.from("gif"), mimeType: "image/gif" }]),
    (error: unknown) => error instanceof WebPilotError && error.code === "UPLOAD_FAILED",
  );

  // 掉登录：明确判定 false / LoginExpiredError
  site.loggedIn = false;
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await chat.waitReady();
  assert.equal(await chat.checkLoggedIn(), false);
  await assert.rejects(() => chat.ensureLoggedIn(), LoginExpiredError);
  site.loggedIn = true;

  // done_text + answer_max_len：超长必须报 ANSWER_TRUNCATED，不静默截断
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  site.replies.length = 0;
  site.replies.push("abcdef完成");
  const doneCfg = platform({ done_text: "完成", answer_max_len: 5 });
  const doneChat = new PlaywrightChatPage(page, doneCfg);
  await doneChat.send("完成测试");
  await assert.rejects(() => doneChat.waitAnswer("完成测试"), (error: unknown) => {
    assert.ok(error instanceof WebPilotError);
    assert.equal((error as WebPilotError).code, "ANSWER_TRUNCATED");
    assert.match(String((error as WebPilotError).message), /超长/);
    return true;
  });

  // 没超长时 answer_max_len 不影响正常返回
  site.replies.length = 0;
  site.replies.push("ab完成");
  const okChat = new PlaywrightChatPage(page, platform({ done_text: "完成", answer_max_len: 5 }));
  await okChat.send("完成测试2");
  assert.equal(await okChat.waitAnswer("完成测试2"), "ab完成");
});

suite("browser: 回答与 prompt 完全相同时也不能被过滤/误判超时", async () => {
  site.replies.length = 0;
  site.replies.push("同名回答");
  const chat = new PlaywrightChatPage(page, platform());
  await chat.send("同名回答");
  assert.equal(await chat.waitAnswer("同名回答"), "同名回答");
});

suite("browser: 抓取时区分纯文字/代码块/行内代码", async () => {
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    const host = document.getElementById("messages")!;
    for (const old of Array.from(host.querySelectorAll(".ai-msg"))) old.remove();
    const div = document.createElement("div");
    div.className = "ai-msg";
    div.innerHTML = "<p>第一段纯文字</p><pre><code>print(123)</code></pre><p>中间 <code>inline()</code> 文字</p><p>结束</p>";
    host.appendChild(div);
  });
  const chat = new PlaywrightChatPage(page, platform());
  const texts = await (chat as unknown as { assistantTexts(): Promise<string[]> }).assistantTexts();
  assert.equal(texts.length, 1);
  assert.match(texts[0]!, /第一段纯文字/);
  assert.match(texts[0]!, /```\nprint\(123\)\n```/);
  assert.match(texts[0]!, /`inline\(\)`/);
  assert.match(texts[0]!, /结束/);
});

suite("chatpage: 用户消息被站点 markdown 改写（吃掉数字行）时仍能判定已发送", async () => {
  // 真实站点（New API 游乐场）会把纯数字行渲染掉，文本永远不等于原文。
  // 若把整段文本当发送判据就会死等 answer_timeout_ms —— 这里必须立刻返回。
  site.mangleUser = true;
  site.defaultReply = "数字行收到";
  try {
    const chat = new PlaywrightChatPage(page, platform({ answer_timeout_ms: 3000 }));
    await chat.waitReady();
    const prompt = "刚才你调用了一次工具，下面是它的结果。\n\n1\n\n请根据上面的结果继续。";
    await chat.send(prompt);
    const started = Date.now();
    const answer = await chat.waitAnswer(prompt);
    assert.equal(answer, "数字行收到");
    assert.ok(Date.now() - started < 2500, "不应等到超时");
  } finally {
    site.mangleUser = false;
  }
});

suite("chatpage: 编辑器型代码块（行号栏/语言标签/复制按钮）不混进抓取文本", async () => {
  // 真实站点（New API 游乐场）用 CodeMirror 渲染代码块：有行号栏、语言标签栏、复制按钮。
  // 整块 textContent 抓回来就是“带行号的假代码”，必须只取 .cm-content 的 .cm-line。
  site.codeMirror = true;
  site.defaultReply = "结果如下：\n```bash\nuname -s\nLinux\n```\n完";
  try {
    const chat = new PlaywrightChatPage(page, platform());
    await chat.waitReady();
    await chat.send("贴一段代码");
    const answer = await chat.waitAnswer("贴一段代码");
    assert.ok(answer.includes("```bash\nuname -s\nLinux\n```"), `围栏与正文不对: ${answer}`);
    assert.ok(!answer.includes("复制代码"), `混入按钮文案: ${answer}`);
    assert.ok(!answer.includes("plaintext"), `混入语言标签栏: ${answer}`);
    assert.ok(!/^\s*[0-9]+\s*$/m.test(answer), `混入行号栏: ${answer}`);
  } finally {
    site.codeMirror = false;
  }
});

suite("chatpage: 等待回答只序列化最后一个气泡（count 仍是全部）", async () => {
  // 等待循环每醒一次都要读回答区；长回答下把前面所有气泡重算一遍是纯浪费。
  // 约定：lastOnly=true → 只返回最后一个气泡文本 + 全部气泡数。
  await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
  await page.evaluate(() => {
    const box = document.getElementById("messages")!;
    box.innerHTML = "";
    for (const text of ["第一条", "第二条", "第三条"]) {
      const div = document.createElement("div");
      div.className = "ai-msg";
      div.textContent = text;
      box.appendChild(div);
    }
  });
  const chat = new PlaywrightChatPage(page, platform());
  const scan = (lastOnly: boolean) => (chat as unknown as {
    assistantScan(lastOnly: boolean): Promise<{ count: number; texts: string[] }>;
  }).assistantScan(lastOnly);
  const last = await scan(true);
  assert.equal(last.count, 3);
  assert.deepEqual(last.texts, ["第三条"]);
  const all = await scan(false);
  assert.equal(all.count, 3);
  assert.deepEqual(all.texts, ["第一条", "第二条", "第三条"]);
});

suite("chatpage: 代码块外壳先出现、正文后渲染时不能把语言标签当答案", async () => {
  // 真机（New API 游乐场）实测：新气泡创建时先只有代码块外壳（语言标签 bash），
  // 完成标记 time 同时也出现了，几十毫秒后正文才渲染。按“有完成标记就返回”会抓到 "bash"。
  site.codeMirror = true;
  site.shellFirstMs = 2000;
  site.defaultReply = '```bash\n{"command":"echo hi","timeout":5}\n```';
  try {
    // 真站点没有“生成中”指示器，只有完成标记 time：靠这个才能复现抓半截的问题
    // poll_ms 调大一点：并行跑测试时 chunk 之间可能出现几十毫秒空档，
    // 安静判据（settle）比 poll_ms 短就会被误判成“已经答完”。
    const chat = new PlaywrightChatPage(page, platform({ generating_selector: "", poll_ms: 150 }));
    await chat.waitReady();
    await chat.send("给我一个 bash 工具块");
    const answer = await chat.waitAnswer("给我一个 bash 工具块");
    assert.notEqual(answer.trim(), "bash", "抓到了只有语言标签的中间态");
    assert.ok(answer.includes('"command":"echo hi"'), `答案不完整: ${answer}`);
  } finally {
    site.codeMirror = false;
    site.shellFirstMs = 0;
  }
});

suite("chatpage: 同一回复里多个编辑器代码块相邻时各自围栏不能被粘在一起", async () => {
  site.codeMirror = true;
  site.defaultReply = '```read\n{"path":"a.txt"}\n```\n```bash\n{"command":"ls"}\n```';
  try {
    const chat = new PlaywrightChatPage(page, platform());
    await chat.waitReady();
    await chat.send("批量调用");
    const answer = await chat.waitAnswer("批量调用");
    const { parseToolBlocks } = await import("../src/tool_format.ts");
    const parsed = parseToolBlocks(answer, [
      { type: "function", function: { name: "read" } },
      { type: "function", function: { name: "bash" } },
    ]);
    assert.deepEqual(parsed.calls.map((c) => c.name), ["read", "bash"]);
  } finally {
    site.codeMirror = false;
  }
});

suite("chatpage: 答案抓取不再折叠空白/删除空括号（工具调用代码块里的缩进和 () 必须原样）", async () => {
  site.codeMirror = true;
  site.defaultReply = '```bash\n{"command":"cat > a.py <<\'EOF\'\\n    def f(): print(f())\\nEOF"}\n```';
  try {
    const chat = new PlaywrightChatPage(page, platform());
    await chat.waitReady();
    await chat.send("写文件");
    const answer = await chat.waitAnswer("写文件");
    const { parseToolBlocks } = await import("../src/tool_format.ts");
    const parsed = parseToolBlocks(answer, [{ type: "function", function: { name: "bash" } }]);
    assert.equal(parsed.calls.length, 1, `解析失败: ${answer}`);
    assert.ok(String(parsed.calls[0]!.arguments.command).includes("\n    def f(): print(f())"), `缩进或括号被改: ${answer}`);
  } finally {
    site.codeMirror = false;
  }
});

suite("browser: 缓存前缀由自己的流水账累积（不看 DOM 量）", async () => {
  site.replies.length = 0;
  site.defaultReply = "收到";
  site.delayMs = 0;
  const dir = await mkdtemp(join(tmpdir(), "webpilot-cache-"));
  const supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dir, pollIntervalMs: 60_000 });
  const store = new SessionPool(dir);
  try {
    await supervisor.start();
    const page = supervisor.pages()[0]!;
    // 换一个从没聊过的会话（服务端历史也是空的），前缀才该是 0
    await page.goto(`${base}/chat/c0fresh${Date.now()}`, { waitUntil: "domcontentloaded" });

    const first = await supervisor.chat("mock", "第一句话");
    assert.equal(first.cachedTokens, 0, "空会话前缀应为 0");
    const after1 = (await store.get("mock"))!;
    assert.equal(after1.turns, 1);
    assert.equal(after1.context_tokens, estimateTokens("第一句话") + estimateTokens("收到"));
    assert.equal(after1.log[0]!.sent_chars, "第一句话".length);

    const second = await supervisor.chat("mock", "第二句话");
    assert.equal(second.cachedTokens, after1.context_tokens, "前缀 = 上一轮结束时的上下文总量");
    const after2 = (await store.get("mock"))!;
    assert.equal(after2.turns, 2);
    assert.equal(after2.context_tokens, after1.context_tokens + estimateTokens("第二句话") + estimateTokens("收到"));

    // 站点把旧气泡卸掉（DOM 残了）：前缀照样按流水账走，不许倒退
    await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll(".user-msg, .ai-msg"));
      for (const node of nodes.slice(0, nodes.length - 1)) node.remove();
    });
    const third = await supervisor.chat("mock", "第三句话");
    assert.equal(third.cachedTokens, after2.context_tokens, "前缀只增不减，DOM 裁掉气泡也不影响");

    // 换了会话（cid 变了）→ 旧账清零，页面已有历史时用 DOM 下限当一次种子（留痕 seeded）
    await new SessionPool(dir).begin("mock", { cid: "c0000dead", url: `${base}/chat/c0000dead` });
    const switched = await supervisor.chat("mock", "换会话后的第一句");
    const afterSwitch = (await store.get("mock"))!;
    assert.equal(afterSwitch.turns, 1, "换会话后流水从 1 重新记");
    assert.equal(afterSwitch.seeded, true, "起点应标记为来自页面种子");
    assert.ok((switched.cachedTokens ?? 0) > 0, "换会话时页面已有历史，前缀应是种子值");

    // DOM 被清空但会话没变（cid 没变、没回首页）→ **不算新会话**：上下文继续累积、设定不重发
    await page.evaluate(() => {
      const box = document.getElementById("messages");
      if (box) box.innerHTML = "";
    });
    const stillSame = await supervisor.chat("mock", "DOM 被清空但会话还在");
    const afterSame = (await store.get("mock"))!;
    assert.ok((stillSame.cachedTokens ?? 0) > 0, "DOM 清空不能当成新会话（站点会虚拟化/卸载气泡）");
    assert.deepEqual(afterSame.setup, { identity: true, tools: true }, "设定状态不能被 DOM 影响");
    assert.equal(afterSame.seeded, true);

    // 回到首页（cid 没了）= 真的开了新会话 → 归零、设定重发
    await page.goto(base, { waitUntil: "domcontentloaded" });
    const fresh = await supervisor.chat("mock", "回到首页后第一句");
    const afterFresh = (await store.get("mock"))!;
    assert.equal(afterFresh.turns, 1, "回到首页应开新会话");
    assert.deepEqual(afterFresh.setup, { identity: false, tools: false }, "新会话要重发设定");
    assert.ok((fresh.cachedTokens ?? 0) >= 0);
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("chatpage: 判不出“发出去了”时，只要回答气泡多了一个就不能死等", async () => {
  // 真机踩到的坑：工具结果那段文本被站点渲染成「bash 的结果：+ PLAINTEXT + 行号 + 正文」，
  // 文本比对必然失败；站点若又不让用户行计数增长，旧逻辑就认为「没发出去」，一直等到超时——
  // 而页面上答案早就出来了（实测等了 180s，答案 6 秒就到了）。
  site.replies.length = 0;
  site.defaultReply = "已经答完了";
  site.delayMs = 0;
  const page = await cdp!.getContext().newPage();
  await page.goto(base, { waitUntil: "domcontentloaded" });
  try {
    const chat = new PlaywrightChatPage(page, platform());
    // 强制“判不出已发送”：这就是真机那种状态
    (chat as any).promptVisible = async () => false;
    await chat.send("bash 的结果：\n\n正文");
    const answer = await chat.waitAnswer("bash 的结果：\n\n正文", 5_000);
    assert.equal(answer, "已经答完了", "新气泡出现了就应该返回，而不是等超时");
  } finally {
    await page.close();
  }
});

suite("browser: 设定状态由会话池记——后续提问不再重发自我介绍/工具说明", async () => {
  site.replies.length = 0;
  site.defaultReply = "收到";
  site.delayMs = 0;
  const dir = await mkdtemp(join(tmpdir(), "webpilot-setup-"));
  const supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dir, pollIntervalMs: 60_000 });
  try {
    await supervisor.start();
    const page = supervisor.pages()[0]!;
    await page.goto(base, { waitUntil: "domcontentloaded" });
    assert.deepEqual(await supervisor.setupState("mock"), { identity: false, tools: false, turns: 0 });

    // 第一问：身份 + 工具说明两轮
    await supervisor.chat("mock", "用户的话\n\n你是一个乐于助人的软件工程助手。", "identity");
    await supervisor.chat("mock", "好的，给你工具：bash ……", "tools");
    assert.deepEqual(await supervisor.setupState("mock"), { identity: true, tools: true, turns: 2 });

    // 站点把页面气泡卸载干净（真机就是这样）→ 设定状态不能跟着丢
    await page.evaluate(() => {
      const box = document.getElementById("messages");
      if (box) box.innerHTML = "";
    });
    assert.deepEqual(await supervisor.setupState("mock"), { identity: true, tools: true, turns: 2 }, "DOM 清空不影响设定状态");

    // 换进程接手（新的 supervisor 读同一份 state）→ 设定状态还在
    const reopened = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dir, pollIntervalMs: 60_000 });
    await reopened.start();
    assert.deepEqual(await reopened.setupState("mock"), { identity: true, tools: true, turns: 2 }, "重启后不该重新发设定");
    await reopened.stop();
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("chatpage: 站点虚拟化（删旧气泡、回答文字又一样）时也要认出新回答", async () => {
  // 真机踩到的坑：页面固定只留 12 个回答气泡，新回答进来时旧气泡被删 → 条数不变；
  // 而且模型连着两次都回“收到” → 文字也一样。旧逻辑两个判据全废，于是死等到 180s 超时。
  site.replies.length = 0;
  site.defaultReply = "收到";
  site.delayMs = 0;
  site.maxRows = 3;
  const page = await cdp!.getContext().newPage();
  await page.goto(base, { waitUntil: "domcontentloaded" });
  try {
    const chat = new PlaywrightChatPage(page, platform());
    const counts: number[] = [];
    for (const prompt of ["问一", "问二", "问三"]) {
      await chat.send(prompt);
      const answer = await chat.waitAnswer(prompt, 5_000);
      assert.equal(answer, "收到", `${prompt} 的回答没认出来`);
      counts.push(await page.evaluate(() => document.querySelectorAll(".ai-msg").length));
    }
    // 上限 3 条 → 第三问时回答条数冻在 2，且两次回答文字都是「收到」：
    // 条数判据和文字判据全废，只有“换了新节点”这条能认出来。
    assert.deepEqual(counts, [1, 2, 2], "回答条数到上限后冻结");
  } finally {
    site.maxRows = 0;
    await page.close();
  }
});

suite("browser: 基线对齐——自己累计只增不减，页面现量只当下限", async () => {
  site.replies.length = 0;
  site.defaultReply = "收到";
  site.delayMs = 0;
  const dir = await mkdtemp(join(tmpdir(), "webpilot-rebase-"));
  const supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dir, pollIntervalMs: 60_000 });
  const store = new SessionPool(dir);
  try {
    await supervisor.start();
    const page = supervisor.pages()[0]!;
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await supervisor.chat("mock", "第一句");
    await supervisor.chat("mock", "第二句");
    const before = (await store.get("mock"))!;
    assert.ok(before.context_tokens > 0);

    // 页面气泡被清空 → 页面现量 0，但自己累计不能被拉低（默认 max 口径）
    await page.evaluate(() => {
      const box = document.getElementById("messages");
      if (box) box.innerHTML = "";
    });
    const kept = await supervisor.rebaseSession("mock");
    assert.equal(kept.page, 0, "页面现量确实是 0");
    assert.equal(kept.after, before.context_tokens, "max 口径不许把基线往下改");
    assert.equal((await store.get("mock"))!.context_tokens, before.context_tokens);

    // 显式要 page 口径：基线归零，但**已经发出去的流水不会被抹掉**（不变量）
    const byPage = await supervisor.rebaseSession("mock", "page");
    assert.equal(byPage.after, before.sent_tokens + before.answer_tokens);
    const entry = (await store.get("mock"))!;
    assert.equal(entry.seed_tokens, 0);
    assert.equal(
      entry.context_tokens,
      entry.seed_tokens + entry.sent_tokens + entry.answer_tokens,
      "context_tokens 必须等于 seed + sent + answer",
    );

    // set 口径：人工给定
    const bySet = await supervisor.rebaseSession("mock", "set", 1234);
    assert.equal(bySet.after, 1234);
    assert.equal((await store.get("mock"))!.page_tokens, 0, "上次页面现量要留痕");
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
  }
});


suite("browser: 账本没了但页面有历史 → 设定不许重发（先看页面，再看账本）", async () => {
  site.replies.length = 0;
  site.defaultReply = "收到";
  site.delayMs = 0;
  const dirA = await mkdtemp(join(tmpdir(), "webpilot-lost-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "webpilot-lost-b-"));
  const first = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dirA, pollIntervalMs: 60_000 });
  try {
    await first.start();
    const page = first.pages()[0]!;
    await page.goto(`${base}/chat/c0lost${Date.now()}`, { waitUntil: "domcontentloaded" });
    await first.chat("mock", "第一句话");
    await first.stop();

    // 换一个空账本重起（= 进程重启后账本没了 / 账本被清）：页面里对话还在
    const second = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dirB, pollIntervalMs: 60_000 });
    try {
      await second.start();
      const state = await second.setupState("mock");
      assert.deepEqual({ identity: state.identity, tools: state.tools }, { identity: true, tools: true }, "页面里有字，就等于设定发过了");
      const entry = await new SessionPool(dirB).get("mock");
      assert.equal(entry?.seeded, true, "顺手把页面现量记成种子");
      assert.ok((entry?.context_tokens ?? 0) > 0);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

suite("browser: 压缩轮不算对话轮数、不重置账本", async () => {
  site.replies.length = 0;
  site.defaultReply = "收到";
  site.delayMs = 0;
  const dir = await mkdtemp(join(tmpdir(), "webpilot-compact-"));
  const supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform()], stateDir: dir, pollIntervalMs: 60_000 });
  const store = new SessionPool(dir);
  try {
    await supervisor.start();
    const page = supervisor.pages()[0]!;
    await page.goto(`${base}/chat/c0compact${Date.now()}`, { waitUntil: "domcontentloaded" });
    await supervisor.chat("mock", "第一句话", undefined, "sid-C", { probes: ["p1"] });
    await supervisor.chat("mock", "第二句话", undefined, "sid-C", { probes: ["p2"] });
    const before = (await store.get("mock#sid-C"))!;
    assert.equal(before.turns, 2);
    assert.deepEqual(before.probes, ["p1", "p2"]);

    // 压缩轮：发一句摘要指令，轮数不动、设定不动、账本不动
    const answer = await supervisor.chat("mock", COMPACTION_PROMPT, undefined, "sid-C", {
      probes: ["p3"],
      compaction: true,
    });
    assert.equal(answer.answer, "收到");
    const after = (await store.get("mock#sid-C"))!;
    assert.equal(after.turns, 2, "压缩轮不许算进对话轮数");
    assert.deepEqual(after.setup, before.setup, "压缩轮不许改设定状态");
    assert.equal(after.cid, before.cid, "压缩轮不许动 cid");
    assert.deepEqual(after.probes, ["p1", "p2"], "压缩 payload 不是对话内容，别记成指纹");
    assert.ok(after.sent_tokens > before.sent_tokens, "压缩轮烧的 token 照记");
  } finally {
    await supervisor.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

suite("browser: waitAnswerStream 思考区+回答区都增量吐", async () => {
  site.thinking = true;
  site.defaultReply = "流式回答正文";
  try {
    const chat = new PlaywrightChatPage(page, platform({
      thinking_selectors: [".thinking-block"],
      exclude_selectors: [".thinking-block"],
    }));
    await chat.waitReady();
    await chat.send("流式问题");
    const thinkingChunks: string[] = [];
    const answerChunks: string[] = [];
    const { thinking, answer } = await chat.waitAnswerStream("流式问题", (t, a) => {
      if (t) thinkingChunks.push(t);
      if (a) answerChunks.push(a);
    });
    assert.equal(answer, "流式回答正文");
    assert.equal(thinking, "思考过程：先想清楚再答。");
    assert.ok(answerChunks.length > 0, "回答区有增量吐出");
    assert.ok(thinkingChunks.length > 0, "思考区有增量吐出");
  } finally {
    site.thinking = false;
  }
});

suite("browser: 同一张 page 连续两次 waitAnswerStream 不许撞 exposeFunction", async () => {
  // 真机踩到的：换会话后再问一轮，Playwright 抛
  // `Function "__wpStreamEmit" has been already registered`，整轮 500，
  // 下游只看到“流莫名其妙断了”。
  site.defaultReply = "第二次流式回答";
  try {
    const chat = new PlaywrightChatPage(page, platform());
    await chat.waitReady();
    await chat.send("第一个问题");
    const firstChunks: string[] = [];
    const first = await chat.waitAnswerStream("第一个问题", (t, a) => { if (a) firstChunks.push(a); });
    assert.equal(first.answer, "第二次流式回答");
    assert.ok(firstChunks.length > 0, "第一次有增量");

    await chat.send("第二个问题");
    const secondChunks: string[] = [];
    const second = await chat.waitAnswerStream("第二个问题", (t, a) => { if (a) secondChunks.push(a); });
    assert.equal(second.answer, "第二次流式回答", "第二次照样能等到回答");
    assert.ok(secondChunks.length > 0, "第二次也有增量（回调换成了新的那个）");
  } finally {
    site.defaultReply = "";
  }
});

suite("browser: 点了发送但页面没出现新气泡 → 立刻报 SEND_FAILED（不许干等超时）", async () => {
  site.dropSends = true;
  try {
    const chat = new PlaywrightChatPage(page, platform({ answer_timeout_ms: 30_000 }));
    await chat.waitReady();
    const started = Date.now();
    await assert.rejects(
      () => chat.send("这一句发不出去"),
      (error: unknown) => {
        assert.ok(error instanceof WebPilotError, "要抛 WebPilotError");
        assert.equal((error as WebPilotError).code, "SEND_FAILED");
        assert.match((error as Error).message, /没出现新气泡/);
        return true;
      },
    );
    assert.ok(Date.now() - started < 20_000, "十几秒内就该报错，不是等 answer_timeout");
  } finally {
    site.dropSends = false;
  }
});

suite("browser: 发送按钮还是 disabled 时不许点（点了会静默丢消息）", async () => {
  const chat = new PlaywrightChatPage(page, platform({ answer_timeout_ms: 2000 }));
  await chat.waitReady();
  await page.evaluate(() => {
    const btn = document.getElementById("send-btn") as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
  });
  try {
    await assert.rejects(
      () => chat.send("按钮点不动"),
      (error: unknown) => {
        assert.equal((error as WebPilotError).code, "SEND_FAILED");
        assert.match((error as Error).message, /disabled/);
        return true;
      },
    );
  } finally {
    await page.evaluate(() => {
      const btn = document.getElementById("send-btn") as HTMLButtonElement | null;
      if (btn) btn.disabled = false;
    });
  }
});

suite("browser: 站点虚拟化（用户气泡数不变）时也能等到回答", async () => {
  // 真机踩过：send() 已经看到新气泡，但等待状态机自己判「发出去了没有」时
  // 靠条数/文字变体，虚拟化站点两条都不成立 → 干等到超时。
  site.maxRows = 2;
  site.defaultReply = "虚拟化下的回答";
  try {
    const chat = new PlaywrightChatPage(page, platform({ answer_timeout_ms: 20_000 }));
    await chat.waitReady();
    await chat.send("第一条");
    const first = await chat.waitAnswerStream("第一条", () => {});
    assert.equal(first.answer, "虚拟化下的回答");
    await chat.send("第二条");
    const second = await chat.waitAnswerStream("第二条", () => {});
    assert.equal(second.answer, "虚拟化下的回答", "第二次也要认出来");
  } finally {
    site.maxRows = 0;
    site.defaultReply = "";
  }
});

test("鼠标轨迹起点：有上次落点就从那儿出发，没有才用随机偏移", () => {
  const target = { x: 900, y: 500 };
  const fixed = () => 0;
  // 第一次：没有落点 → 目标 ±(120,80)
  assert.deepEqual(trajectoryStart(target, null, fixed), { x: 900, y: 500 });
  assert.deepEqual(trajectoryStart(target, null, (min, max) => (min + max) / 2), { x: 900, y: 500 });
  assert.deepEqual(trajectoryStart(target, null, (min) => min), { x: 780, y: 420 });
  assert.deepEqual(trajectoryStart(target, null, (_min, max) => max), { x: 1020, y: 580 });
  // 第二次：从上次落点附近出发（±14,±12），不是再从角落跳过去
  const from = trajectoryStart(target, { x: 200, y: 100 }, (min, max) => (min + max) / 2);
  assert.deepEqual(from, { x: 200, y: 100 });
  const near = trajectoryStart(target, { x: 200, y: 100 }, (_min, max) => max);
  assert.ok(Math.abs(near.x - 200) <= 14 && Math.abs(near.y - 100) <= 12, `要贴着上次落点：${JSON.stringify(near)}`);
});

suite("browser: 页面上有没收尾的回答就不发（共用电脑时有人手动发过）", async () => {
  site.defaultReply = "有人手动发过";
  const chat = new PlaywrightChatPage(page, platform());
  await chat.waitReady();
  await chat.send("第一轮");
  await chat.waitAnswer("第一轮");
  // 完成标记配成永远匹配不到 → 认为最后一条还没收尾
  const busyChat = new PlaywrightChatPage(page, platform({ done_selector: ".never-done-marker" }));
  await busyChat.waitReady();
  await assert.rejects(
    () => busyChat.send("第二轮"),
    (error: unknown) => {
      assert.ok(error instanceof WebPilotError);
      assert.equal(error.code, "SEND_FAILED");
      assert.match(error.message, /没收尾/);
      return true;
    },
  );
  // 配了正确的完成标记就照常发
  const okChat = new PlaywrightChatPage(page, platform({ done_selector: ".ai-msg" }));
  await okChat.waitReady();
  await okChat.send("配了标记就能发");
  await okChat.waitAnswer("配了标记就能发");
});

suite("browser: 列表/标题还原成 markdown（站点圆点是 CSS ::marker，innerText 取不到）", async () => {
  const chat = new PlaywrightChatPage(page, platform());
  await chat.waitReady();
  await page.evaluate(() => {
    const div = document.createElement("div");
    div.className = "ai-msg";
    div.id = "markdown-probe";
    div.innerHTML =
      '<p class="my-3">前言一句</p>' +
      '<h2 class="mt-6">真正没意义的</h2>' +
      '<ol class="list-decimal"><li><p>第一个</p><ul class="list-disc"><li><p>子项甲</p></li><li><p>子项乙</p></li></ul></li><li><p>第二个</p></li></ol>';
    document.body.appendChild(div);
  });
  try {
    const scanned = await (chat as unknown as {
      assistantScan(lastOnly: boolean): Promise<{ texts: string[] }>;
    }).assistantScan(true);
    const text = scanned.texts.at(-1) ?? "";
    assert.match(text, /^前言一句$/m, `段落：${JSON.stringify(text)}`);
    assert.match(text, /^## 真正没意义的$/m, `标题：${JSON.stringify(text)}`);
    assert.match(text, /^1\. 第一个$/m, `有序列表：${JSON.stringify(text)}`);
    assert.match(text, /^ {2}- 子项甲$/m, `嵌套无序列表：${JSON.stringify(text)}`);
    assert.match(text, /^2\. 第二个$/m);
    // 段落之间要空行，否则客户端渲染成一整段
    assert.match(text, /前言一句\n\n## 真正没意义的/);
  } finally {
    await page.evaluate(() => document.querySelector("#markdown-probe")?.remove());
  }
});

suite("browser: 站点只开了个空的回答气泡 → 20s 内早报 NO_ANSWER_STARTED，不等满 answer_timeout", async () => {
  site.defaultReply = "这条不会被写出来";
  site.emptyAnswer = true;
  try {
    const chat = new PlaywrightChatPage(
      page,
      platform({ first_answer_timeout_ms: 600, answer_timeout_ms: 30_000 }),
    );
    await chat.waitReady();
    const t0 = Date.now();
    await assert.rejects(
      async () => {
        await chat.send("上游会不会回？");
        await chat.waitAnswerStream("上游会不会回？", () => undefined);
      },
      (error: unknown) => {
        assert.ok(error instanceof WebPilotError);
        assert.equal(error.code, "NO_ANSWER_STARTED");
        assert.match(error.message, /一个字都没写/);
        return true;
      },
    );
    const cost = Date.now() - t0;
    assert.ok(cost < 10_000, `要在 10s 内报出来（实际 ${cost}ms），不许等满 30s`);
  } finally {
    site.emptyAnswer = false;
  }
});

suite("browser: 平台没有 tab 时自动开一个（老项目 hub._ensure_page_locked 那套）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-sup-open-"));
  const absent = platform({ key: "autopen", url: `${base}/?slot=autopen`, page_url_contains: "?slot=autopen" });
  const supervisor = new TargetSupervisor({ cdpUrl, platforms: [absent], stateDir: dir, pollIntervalMs: 60_000 });
  try {
    const before = cdp!.pages().length;
    await supervisor.start();
    assert.equal(supervisor.status().length, 1, "缺 tab 时应该自己开一个");
    assert.deepEqual(supervisor.missingTargets(), []);
    assert.equal(cdp!.pages().length, before + 1);
    assert.ok(supervisor.status()[0]!.url.includes("?slot=autopen"));
  } finally {
    await supervisor.stop();
    // 别把自动开的 tab 留给后面的用例
    for (const page of cdp!.pages()) {
      if (page.url().includes("?slot=autopen")) await page.close().catch(() => undefined);
    }
    await rm(dir, { recursive: true, force: true });
  }
});
