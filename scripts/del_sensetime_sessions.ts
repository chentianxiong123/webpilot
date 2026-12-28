/**
 * 删商汤侧边栏的历史会话（照抄老项目 tools/del_sensetime_browser_sessions.py）。
 *
 * 浏览器走 CDP 连现有 Chrome（不新开 profile），侧边栏展开/枚举/删除
 * 走 src/sensetime_sidebar.ts 统一层，本文件只负责命令行参数。
 *
 * 用法:
 *   node scripts/del_sensetime_sessions.ts all       # 全删商汤会话
 *   node scripts/del_sensetime_sessions.ts 诺贝尔     # 只删标题含关键词的
 *   node scripts/del_sensetime_sessions.ts --dry     # 只列出不删
 * 可选: --cdp http://127.0.0.1:9222 --platform platform.sensetime.json
 */
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";
import { DEFAULT_PLATFORM, type ChatPlatformConfig } from "../src/config.ts";
import { countVisible, deleteOne, ensureSideOpen, visibleTitles } from "../src/sensetime_sidebar.ts";

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

const raw = process.argv.slice(2);
const dry = raw.includes("--dry");
const cdp = argValue(raw, "--cdp") ?? "http://127.0.0.1:9222";
const platformFile = argValue(raw, "--platform") ?? "platform.sensetime.json";
const positional = raw.filter((a, i) => !a.startsWith("--") && raw[i - 1] !== "--cdp" && raw[i - 1] !== "--platform");
const kw = positional[0] === "all" || positional[0] === undefined ? "" : positional[0];

const cfg = { ...DEFAULT_PLATFORM, ...(JSON.parse(await readFile(platformFile, "utf8")) as ChatPlatformConfig) };
const itemSel = cfg.sidebar_item_selector;
const itemSelector = Array.isArray(itemSel) ? (itemSel[0] ?? '[class*="chat-history-item"]') : (itemSel ?? '[class*="chat-history-item"]');

const browser = await chromium.connectOverCDP(cdp);
const ctx = browser.contexts()[0];
if (!ctx) throw new Error("CDP 没有可用的浏览器上下文");
const page = ctx.pages().find((p) => p.url().includes("chat.sensetime.com"));
if (!page) throw new Error("没有商汤 tab（先打开 https://chat.sensetime.com/）");

await ensureSideOpen(page, itemSelector);
const titles = (await visibleTitles(page, itemSelector)).filter((t) => !kw || t.includes(kw));
console.error(`侧边栏会话（匹配 ${JSON.stringify(kw)}）共 ${titles.length} 条:`);
for (const t of titles) console.error(`  - ${t.slice(0, 45)}`);

if (dry) {
  console.error("--dry 模式，不删");
  await browser.close().catch(() => undefined);
  process.exit(0);
}

let deleted = 0;
for (let i = 0; i < 200; i += 1) {
  const remain = await countVisible(page, itemSelector);
  if (remain === 0) break;
  const r = await deleteOne(page, kw, itemSelector);
  if (r === "deleted") deleted += 1;
  else {
    console.error(`  停止：${r}`);
    break;
  }
}
console.error(`已删 ${deleted} 条，剩余 ${await countVisible(page, itemSelector)} 条`);
await browser.close().catch(() => undefined);
process.exit(0);
