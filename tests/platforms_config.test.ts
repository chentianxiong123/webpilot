/**
 * 老项目（AIweb2mcp/platforms_data.json）适配过 10 家站点，选择器是长期真机踩出来的。
 * 这些配置整体搬进 `platforms/*.json`，这里守住三件事：
 *   1. 能过 webpilot 自己的配置校验（别搬来一堆跑不起来的字段名）
 *   2. 关键选择器齐全（输入框、消息、回答、续接正则）
 *   3. 只在 Playwright locator 上能用的选择器（`text=` / `:has-text()`）不许出现在
 *      `page.evaluate + querySelectorAll` 那条路径用的字段上
 */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { loadPlatformConfigFile, selectorCandidates, validatePlatformConfig } from "../src/config.ts";

const DIR = new URL("../platforms/", import.meta.url).pathname;

/** 只在 locator 上能解析、querySelectorAll 会直接抛的选择器。 */
const LOCATOR_ONLY = /^(text=|xpath=|css=)|:has-text\(|:text\(|>>/;

async function allConfigs() {
  const names = (await readdir(DIR)).filter((name) => name.endsWith(".json")).sort();
  const out = [];
  for (const name of names) out.push(await loadPlatformConfigFile(join(DIR, name)));
  return out;
}

test("platforms: 老项目的 10 家都搬过来了，且能过配置校验", async () => {
  const configs = await allConfigs();
  assert.equal(configs.length, 10, "老项目 platforms_data.json 里正好 10 家");
  const keys = configs.map((cfg) => cfg.key).sort();
  assert.deepEqual(keys, [
    "deepseek", "doubao", "kimi", "metaso", "qwen", "qwen_intl", "sensetime", "wenxin", "yuanbao", "zhipu",
  ]);
  for (const cfg of configs) {
    assert.doesNotThrow(() => validatePlatformConfig(cfg), `平台 ${cfg.key} 配置不合法`);
    assert.ok(selectorCandidates(cfg.input_selector).length > 0, `${cfg.key} 缺输入框`);
    assert.ok(selectorCandidates(cfg.message_selector).length > 0, `${cfg.key} 缺消息选择器`);
    assert.ok(cfg.name, `${cfg.key} 缺站点名`);
    assert.ok(cfg.page_url_contains, `${cfg.key} 缺 page_url_contains`);
  }
});

test("platforms: 续接正则和地址模板成对出现，且能从真地址里取到 id", async () => {
  for (const cfg of await allConfigs()) {
    if (cfg.conversation_mode !== "url") continue;
    assert.ok(cfg.conversation_id_pattern, `${cfg.key} url 模式缺 conversation_id_pattern`);
    assert.ok(cfg.conversation_url_fmt, `${cfg.key} url 模式缺 conversation_url_fmt`);
    // 拿模板自己拼一个地址，再用正则取回来：两边必须自洽
    // （豆包这类只认数字 id，所以给几个候选，能取回来一个就算自洽）
    const base = cfg.url.replace(/\/$/, "");
    const pattern = new RegExp(cfg.conversation_id_pattern!);
    const samples = ["0123abcd", "0123", "abc-123"];
    const round = samples.filter((id) => pattern.exec(cfg.conversation_url_fmt!.replace("{base}", base).replace("{id}", id))?.[1] === id);
    assert.ok(round.length > 0, `${cfg.key} 的正则从自己的模板地址里取不回任何 id`);
  }
});

test("platforms: locator 专用选择器只许出现在登录态字段上", async () => {
  // captureBaseline / userRowCount / conversationTokens / newConversation 都走 page.evaluate，
  // 那些字段里混进 text= 或 :has-text() 会直接抛错。
  const evaluateFields = ["input_selector", "send_selector", "message_selector", "assistant_selector", "user_selector"] as const;
  for (const cfg of await allConfigs()) {
    for (const field of evaluateFields) {
      const value = cfg[field];
      if (!value) continue;
      for (const selector of selectorCandidates(value)) {
        assert.ok(
          !LOCATOR_ONLY.test(selector),
          `${cfg.key} 的 ${field} 用了 locator 专用选择器 ${selector}（evaluate 路径跑不了）`,
        );
      }
    }
  }
});

test("platforms: 商汤这类要侧边栏的站点，选择器也搬过来了", async () => {
  const sensetime = await loadPlatformConfigFile(join(DIR, "sensetime.json"));
  assert.ok(sensetime.assistant_selector, "商汤缺回答选择器");
  assert.ok(sensetime.user_selector, "商汤缺用户消息选择器");
  assert.ok((sensetime.generating_selector ?? "").length > 0, "商汤缺生成中信号");
});

test("platforms: 带上传能力的站点保留了可传扩展名", async () => {
  const deepseek = await loadPlatformConfigFile(join(DIR, "deepseek.json"));
  assert.ok((deepseek.upload_accept ?? []).includes(".pdf"));
  const doubao = await loadPlatformConfigFile(join(DIR, "doubao.json"));
  assert.ok((doubao.upload_accept ?? []).length > 10);
});
