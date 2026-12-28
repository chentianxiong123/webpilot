import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadAppConfigFile, loadPlatformConfigFile, parseAppConfig, selectorCandidates } from "../src/config.ts";
import { assertProfileFree, buildChromeLaunchArgs, markProfileUsed, ProfileManager } from "../src/profiles.ts";
import { BrowserError } from "../src/errors.ts";

const base = {
  key: "mock",
  url: "https://mock.example/",
  page_url_contains: "mock.example",
  input_selector: "#input",
  message_selector: ".ai-msg",
  conversation_mode: "url",
  conversation_id_pattern: "/chat/([a-f0-9]+)",
  conversation_url_fmt: "{base}/chat/{id}",
};
const other = { ...base, key: "other", url: "https://other.example/", page_url_contains: "other.example" };

async function writeConfig(text: string): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-cfg-"));
  const file = join(dir, "config.json");
  await writeFile(file, text, "utf8");
  return { dir, file };
}

test("config: 数组与 {platforms} 多平台加载", async () => {
  const a = await writeConfig(JSON.stringify([base, other]));
  const b = await writeConfig(JSON.stringify({ cdp_url: "http://127.0.0.1:9222", state_dir: "st", platforms: [base, other] }));
  try {
    const fromArray = await loadAppConfigFile(a.file);
    assert.deepEqual(fromArray.platforms.map((p) => p.key), ["mock", "other"]);
    const fromObject = await loadAppConfigFile(b.file);
    assert.equal(fromObject.cdp_url, "http://127.0.0.1:9222");
    assert.equal(fromObject.state_dir, "st");
    assert.deepEqual(fromObject.platforms.map((p) => p.key), ["mock", "other"]);
  } finally {
    await rm(a.dir, { recursive: true, force: true });
    await rm(b.dir, { recursive: true, force: true });
  }
});

test("config: 单平台文件仍可读，多平台时单平台加载器明确报错", async () => {
  const single = await writeConfig(JSON.stringify(base));
  const multi = await writeConfig(JSON.stringify([base, other]));
  try {
    assert.equal((await loadPlatformConfigFile(single.file)).key, "mock");
    await assert.rejects(() => loadPlatformConfigFile(multi.file), /多个平台/);
  } finally {
    await rm(single.dir, { recursive: true, force: true });
    await rm(multi.dir, { recursive: true, force: true });
  }
});

test("config: 重复 key、空数组、非法 JSON 明确报错", async () => {
  assert.throws(() => parseAppConfig([base, base]), /重复/);
  assert.throws(() => parseAppConfig([]), /至少需要一个平台/);
  assert.throws(() => parseAppConfig({ platforms: "x" }), /platforms 必须是数组/);
  assert.throws(() => parseAppConfig(null), /JSON 对象或数组/);
  const bad = await writeConfig("{not json");
  try {
    await assert.rejects(() => loadAppConfigFile(bad.file));
  } finally {
    await rm(bad.dir, { recursive: true, force: true });
  }
});

test("profiles: 启动参数包含独立 user-data-dir 与 CDP 端口", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-prof-"));
  try {
    const manager = new ProfileManager(dir);
    await manager.create("alice");
    const args = manager.launchArgs("alice", 9222);
    assert.ok(args.includes("--remote-debugging-port=9222"));
    assert.ok(args.some((arg) => arg.startsWith("--user-data-dir=") && arg.includes(join(dir, "alice"))));
    assert.ok(args.includes("--no-first-run"));
    const headless = buildChromeLaunchArgs("/tmp/p", 9333, { headless: true, extraArgs: ["--disable-gpu"] });
    assert.ok(headless.includes("--headless=new"));
    assert.ok(headless.includes("--disable-gpu"));
    assert.throws(() => buildChromeLaunchArgs("/tmp/p", 0), BrowserError);
    assert.throws(() => manager.launchArgs("alice", 70000), BrowserError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("config: user_agent 字段解析（只给这个平台覆盖 UA）", async () => {
  const { parseAppConfig } = await import("../src/config.ts");
  const parsed = parseAppConfig({
    key: "mimo", url: "https://mimo.mi.com/", page_url_contains: "mimo.mi.com",
    input_selector: "textarea", message_selector: "div", conversation_mode: "none",
    user_agent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.4370.61",
  });
  assert.match(parsed.platforms[0]!.user_agent ?? "", /Edg\/158\.0\.4370\.61/);
});

test("config: selectorCandidates 支持字符串/分号/数组并去重去空", () => {
  assert.deepEqual(selectorCandidates("#a;#b; #a ;  "), ["#a", "#b"]);
  assert.deepEqual(selectorCandidates(["#x", " #y ", "#x"]), ["#x", "#y"]);
  assert.deepEqual(selectorCandidates(""), []);
  assert.deepEqual(selectorCandidates(undefined), []);
});

test("config: rate_limit 已废除——配置里还写着就直接报错", async () => {
  const { parseAppConfig } = await import("../src/config.ts");
  const basePlatform = {
    key: "p1", url: "http://x/", page_url_contains: "http://x/",
    input_selector: "#in", message_selector: "#msg",
    conversation_mode: "none",
  };
  parseAppConfig({ platforms: [basePlatform] });
  assert.throws(
    () => parseAppConfig({ platforms: [basePlatform], rate_limit: { max_rounds_per_day: 5 } }),
    /已废除/,
  );
  assert.throws(
    () => parseAppConfig({ platforms: [basePlatform], rate_limit: { ask_interval_min_ms: 2000, ask_interval_max_ms: 9000 } }),
    /已废除/,
  );
});

test("profiles: 反自动化启动参数对齐老项目（AutomationControlled + 1280x720）", () => {
  const args = buildChromeLaunchArgs("/tmp/p", 9333);
  assert.ok(args.includes("--disable-blink-features=AutomationControlled"), "缺 AutomationControlled");
  assert.ok(args.includes("--no-first-run") && args.includes("--no-default-browser-check"));
  const off = buildChromeLaunchArgs("/tmp/p", 9333, { offscreen: true, screenSize: { width: 1920, height: 1080 } });
  assert.ok(off.includes("--window-size=1280,720"), "offscreen 窗口尺寸照老项目");
  assert.ok(off.includes("--window-position=-2320,-1280"), `坐标按屏幕算：${off.join(" ")}`);
  // 4K 屏：坐标跟着变大，窗口不会露在屏幕里
  const wide = buildChromeLaunchArgs("/tmp/p", 9333, { offscreen: true, screenSize: { width: 3840, height: 2160 } });
  const pos = wide.find((a) => a.startsWith("--window-position="))!;
  const [px, py] = pos.replace("--window-position=", "").split(",").map(Number);
  assert.ok(px! + 1280 <= 0, `整窗要在屏幕外：x=${px}`);
  assert.ok(py! + 720 <= 0, `整窗要在屏幕外：y=${py}`);
  // headless 不给坐标（没有窗口）
  const hl = buildChromeLaunchArgs("/tmp/p", 9333, { offscreen: true, headless: true });
  assert.ok(!hl.some((a) => a.startsWith("--window-position")), "headless 不该带窗口坐标");
});

test("profiles: 启动参数带三个防降频开关（窗口挪出屏幕/最小化时 DOM 更新不许卡）", () => {
  const args = buildChromeLaunchArgs("/tmp/p", 9333);
  for (const flag of [
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ]) {
    assert.ok(args.includes(flag), `缺少 ${flag}`);
  }
});

test("profile 锁：同一个 profile 不许两个进程同时开（pid 死了当没锁）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-lock-"));
  const profile = join(dir, "profile");
  try {
    await mkdir(profile, { recursive: true });
    await assertProfileFree(profile); // 没有锁文件
    await markProfileUsed(profile, process.pid); // 当前进程活着
    await assert.rejects(() => assertProfileFree(profile), /正在被 pid/);
    await markProfileUsed(profile, 999_999); // 死 pid
    await assertProfileFree(profile); // 当没有锁，可以接管
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
