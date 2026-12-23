/**
 * New API 游乐场多场景真机测试（只测链路，不断言语义质量）。
 * 运行：npm run smoke:newapi:scenarios
 * 模型固定 agnes/agnes-3.0-flash；每场景前重载页面清空游乐场会话。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright";
import { loadPlatformConfigFile } from "../src/config.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import type { ToolDefinition } from "../src/tool_format.ts";
import { ensureBrowser, ensurePlayground, selectModel, NEWAPI_CDP } from "./newapi_page.ts";

const run = promisify(execFile);
const MODEL = process.env.NEWAPI_MODEL ?? "agnes/agnes-3.0-flash";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 只暴露 bash：网页提示词是写死的 bash-only 说明，多给工具模型也用不上。
const TOOLS: ToolDefinition[] = [
  { type: "function", function: { name: "bash", description: "执行 shell 命令并返回输出", parameters: { properties: { command: { type: "string" }, timeout: { type: "integer" } } } } },
];

async function execTool(name: string, args: Record<string, string>): Promise<string> {
  if (name !== "bash") throw new Error(`只暴露 bash，却收到工具 ${name}`);
  const { stdout, stderr } = await run("bash", ["-lc", args.command ?? ""]);
  return `${stdout}${stderr}`.trim();
}

interface Ctx {
  api: string;
  page: Page;
  supervisor: TargetSupervisor;
}

async function post(api: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${api}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, json: { raw: text } };
  }
}

async function postSse(api: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`${api}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(body as object), stream: true }),
  });
  return { status: res.status, text: await res.text() };
}

function sseParts(text: string): { content: string; toolCalls: Array<{ name: string; arguments: string }>; done: boolean; finish: Array<string | null> } {
  let content = "";
  let done = false;
  const finish: Array<string | null> = [];
  const calls = new Map<number, { name: string; arguments: string }>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const payload = line.slice(6);
    if (payload === "[DONE]") { done = true; continue; }
    const chunk = JSON.parse(payload);
    const choice = chunk.choices?.[0];
    if (!choice) continue;
    content += choice.delta?.content ?? "";
    for (const call of choice.delta?.tool_calls ?? []) {
      const index = call.index ?? 0;
      const current = calls.get(index) ?? { name: "", arguments: "" };
      if (call.function?.name) current.name += call.function.name;
      if (call.function?.arguments) current.arguments += call.function.arguments;
      calls.set(index, current);
    }
    if (choice.finish_reason) finish.push(choice.finish_reason);
  }
  return { content, toolCalls: [...calls.values()], done, finish };
}

/**
 * 清空游乐场会话：只用页面自带「清空聊天历史」，绝不 reload。
 * reload 会重新走 refresh token 轮换（旧 token 被复用 → 会话被撤 → 跳登录页），
 * 老项目的真机测试同样是「一个浏览器干到底」。
 */
async function reset(ctx: Ctx): Promise<void> {
  const answers = () => ctx.page.evaluate(() => document.querySelectorAll(".is-assistant").length);
  if ((await answers()) === 0) {
    await ctx.supervisor.reconcile();
    return;
  }
  // 「清空聊天历史」会弹 alertdialog 二次确认，必须点「清空」
  const dialog = ctx.page.locator('[role="alertdialog"]');
  const confirm = dialog.locator('button').filter({ hasText: /^清空$/ }).last();
  if ((await dialog.count()) === 0) {
    const clear = ctx.page.locator('button[aria-label="清空聊天历史"]').last();
    if ((await clear.count()) === 0) {
      throw new Error("找不到「清空聊天历史」按钮：拒绝 reload（会触发 refresh 轮换），请确认游乐场可交互");
    }
    if (await clear.isDisabled()) {
      throw new Error("「清空聊天历史」按钮是 disabled：游乐场可能仍在生成中");
    }
    await clear.click({ timeout: 15_000 });
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
  }
  await confirm.click({ timeout: 10_000 });
  for (let i = 0; i < 24; i += 1) {
    if ((await answers()) === 0) {
      await ctx.supervisor.reconcile();
      return;
    }
    await sleep(500);
  }
  throw new Error(`清空会话失败：仍剩 ${await answers()} 条回答`);
}


const results: Array<{ name: string; ok: boolean; detail: string }> = [];
/** 只跑指定场景：SCENARIO=S4 npm run test:browser（S1 不会误匹配 S10） */
const ONLY = process.env.SCENARIO ?? "";

async function scenario(name: string, ctx: Ctx, fn: () => Promise<string>): Promise<void> {
  if (ONLY) {
    const id = name.split(" ")[0] ?? "";
    if (id !== ONLY) return;
  }
  process.stdout.write(`\n=== ${name}\n`);
  try {
    await reset(ctx);
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`✔ ${name}: ${detail}`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ name, ok: false, detail });
    console.log(`✖ ${name}: ${detail}`);
  }
}

const stateDir = await mkdtemp(join(tmpdir(), "webpilot-newapi-scn-state-"));
const cdpUrl = NEWAPI_CDP;
const platform = await loadPlatformConfigFile("platform.newapi.json");
let server: OpenAiServer | null = null;
let supervisor: TargetSupervisor | null = null;
try {
  // 一个浏览器干到底：已在跑就接管，没跑就起一个持久 profile 并留着
  const handle = await ensureBrowser();
  const page = handle.page;
  await ensurePlayground(page);
  await selectModel(page, MODEL);
  // 不传 pollIntervalMs：走生产默认的纯事件驱动 reconcile
  supervisor = new TargetSupervisor({ cdpUrl, platforms: [platform], stateDir });
  await supervisor.start();
  server = new OpenAiServer({
    backend: { models: () => [platform.key], ask: (model, text) => supervisor!.chat(model, text) },
    port: 0,
  });
  const apiBase = await server.listen();
  const ctx: Ctx = { api: apiBase, page, supervisor };
  console.log("API:", ctx.api, "MODEL:", MODEL);

  // 1. 纯对话多轮：第二轮回问上一句
  await scenario("S1 纯对话两轮（会话上下文）", ctx, async () => {
    const first = await post(ctx.api, { model: platform.key, messages: [{ role: "user", content: "请只回复四个字：第一轮完成" }] });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.choices[0].finish_reason, "stop");
    const answer1 = String(first.json.choices[0].message.content);
    const second = await post(ctx.api, { model: platform.key, messages: [
      { role: "user", content: "请只回复四个字：第一轮完成" },
      first.json.choices[0].message,
      { role: "user", content: "我上一句话是什么？原样引用。" },
    ] });
    assert.equal(second.status, 200, JSON.stringify(second.json));
    const answer2 = String(second.json.choices[0].message.content);
    assert.ok(answer2.length > 0, "第二轮无内容");
    console.log(`  [S1] 轮1=${JSON.stringify(answer1)} 轮2=${JSON.stringify(answer2)}`);
    // 网页会话自己带上下文：第二轮必须能引用第一轮原话，否则说明续接没接上
    assert.ok(answer2.includes("第一轮完成"), `第二轮没能引用上一句话：${JSON.stringify(answer2)}`);
    // usage 按字符估算，不能是 0
    assert.ok(first.json.usage.prompt_tokens > 0, "usage.prompt_tokens 未估算");
    assert.ok(first.json.usage.total_tokens >= first.json.usage.prompt_tokens, "usage 字段自相矛盾");
    return `轮1=${JSON.stringify(answer1)} 轮2引用原话=true`;
  });

  // 2. 单工具闭环
  await scenario("S2 单工具闭环 bash", ctx, async () => {
    const turn1 = await post(ctx.api, { model: platform.key, tools: TOOLS, messages: [{ role: "user", content: "用 bash 工具执行 uname -s，只输出工具调用。" }] });
    assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
    const calls = turn1.json.choices[0].message.tool_calls ?? [];
    assert.ok(calls.length >= 1, "无 tool_calls");
    const results2 = [];
    for (const call of calls) results2.push({ id: call.id, content: await execTool(call.function.name, JSON.parse(call.function.arguments)) });
    const turn2 = await post(ctx.api, { model: platform.key, tools: TOOLS, messages: [
      { role: "user", content: "用 bash 工具执行 uname -s，只输出工具调用。" },
      turn1.json.choices[0].message,
      ...results2.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.content })),
    ] });
    assert.equal(turn2.status, 200, JSON.stringify(turn2.json));
    assert.equal(turn2.json.choices[0].finish_reason, "stop");
    return `工具=${calls.map((c: any) => c.function.name).join(",")} 结果=${JSON.stringify(results2[0]!.content)} 最终=${JSON.stringify(String(turn2.json.choices[0].message.content).slice(0, 40))}`;
  });

  // 3. 一次多个工具块 → 多个 tool_calls
  await scenario("S3 一次两个 bash 代码块 → 两个 tool_calls", ctx, async () => {
    const turn1 = await post(ctx.api, { model: platform.key, tools: TOOLS, messages: [{
      role: "user",
      content: "请在一次回复里输出两个 bash 代码块：第一个执行 echo A，第二个执行 cat /etc/hostname。不要输出其它文字。",
    }] });
    assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
    const calls = turn1.json.choices[0].message.tool_calls ?? [];
    assert.ok(calls.length >= 2, `期望≥2 个 tool_calls，实际 ${calls.length}`);
    const names = calls.map((c: any) => c.function.name);
    const outputs = [];
    for (const call of calls) outputs.push(await execTool(call.function.name, JSON.parse(call.function.arguments)));
    return `tool_calls=${calls.length} 名称=${JSON.stringify(names)} 输出=${JSON.stringify(outputs.map((o) => o.slice(0, 20)))}`;
  });

  // 4. 三轮工具循环
  await scenario("S4 三轮工具循环", ctx, async () => {
    const messages: any[] = [{ role: "user", content: "分三次调用 bash：第一次执行 echo 1，第二次执行 echo 2，第三次执行 echo 3。每次只输出一个 bash 代码块，等我回灌结果再继续。" }];
    const seen: string[] = [];
    for (let round = 1; round <= 3; round += 1) {
      const res = await post(ctx.api, { model: platform.key, tools: TOOLS, messages });
      const fr = res.json?.choices?.[0]?.finish_reason;
      const names = (res.json?.choices?.[0]?.message?.tool_calls ?? []).map((c: any) => c.function.name);
      console.log(`  [S4] 轮${round} status=${res.status} finish=${fr} tools=${JSON.stringify(names)} 已有消息=${messages.length}`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const message = res.json.choices[0].message;
      const calls = message.tool_calls ?? [];
      assert.ok(calls.length >= 1, `第 ${round} 轮没有 tool_calls（finish=${fr}）`);
      messages.push(message);
      for (const call of calls) {
        const out = await execTool(call.function.name, JSON.parse(call.function.arguments));
        seen.push(out);
        messages.push({ role: "tool", tool_call_id: call.id, content: out });
      }
    }
    const final = await post(ctx.api, { model: platform.key, tools: TOOLS, messages });
    assert.equal(final.status, 200, JSON.stringify(final.json));
    assert.equal(final.json.choices[0].finish_reason, "stop", "收尾轮未给出最终文本");
    return `3 轮工具输出=${JSON.stringify(seen)} 最终=${JSON.stringify(String(final.json.choices[0].message.content).slice(0, 40))}`;
  });

  // 5. 大工具输出回灌
  await scenario("S5 大输出回灌（seq 1 300）", ctx, async () => {
    const turn1 = await post(ctx.api, { model: platform.key, tools: TOOLS, messages: [{ role: "user", content: "用 bash 工具执行命令 seq 1 300，只输出工具调用。" }] });
    assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
    const call = (turn1.json.choices[0].message.tool_calls ?? [])[0];
    assert.ok(call, "无 tool_calls");
    const out = await execTool(call.function.name, JSON.parse(call.function.arguments));
    assert.ok(out.length > 1000, `工具输出过短: ${out.length}`);
    const turn2 = await post(ctx.api, { model: platform.key, tools: TOOLS, messages: [
      { role: "user", content: "用 bash 工具执行命令 seq 1 300，只输出工具调用。" },
      turn1.json.choices[0].message,
      { role: "tool", tool_call_id: call.id, content: out },
    ] });
    assert.equal(turn2.status, 200, JSON.stringify(turn2.json));
    const answer = String(turn2.json.choices[0].message.content);
    assert.ok(answer.length > 0, "无最终文本");
    return `工具输出 ${out.length} 字符 → 最终回答 ${answer.length} 字符，末行命中=${answer.includes("300")}`;
  });

  // 6. 正文 + 工具块混合
  await scenario("S6 正文与工具块混合（content + tool_calls）", ctx, async () => {
    const turn1 = await post(ctx.api, { model: platform.key, tools: TOOLS, messages: [{
      role: "user",
      content: "先用一句话说明你要执行什么，然后输出一个 bash 工具块执行 echo hi。",
    }] });
    assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
    const message = turn1.json.choices[0].message;
    const calls = message.tool_calls ?? [];
    assert.ok(calls.length >= 1, "无 tool_calls");
    const content = String(message.content ?? "");
    return `tool_calls=${calls.length} content=${JSON.stringify(content.slice(0, 40))}`;
  });

  // 7. SSE：工具轮 + 最终轮
  await scenario("S7 SSE 工具轮与最终轮", ctx, async () => {
    const turn1 = await postSse(ctx.api, { model: platform.key, tools: TOOLS, messages: [{ role: "user", content: "用 bash 工具执行 echo sse-ok，只输出工具调用。" }] });
    assert.equal(turn1.status, 200, turn1.text.slice(0, 200));
    const parsed1 = sseParts(turn1.text);
    assert.ok(parsed1.done, "缺 [DONE]");
    assert.ok(parsed1.toolCalls.length >= 1, "SSE 未产出 tool_calls");
    assert.ok(parsed1.finish.includes("tool_calls"), `finish_reason=${JSON.stringify(parsed1.finish)}`);
    const name = parsed1.toolCalls[0]!.name;
    const args = JSON.parse(parsed1.toolCalls[0]!.arguments);
    const out = await execTool(name, args);
    const toolCallsMessage = { role: "assistant", content: null, tool_calls: parsed1.toolCalls.map((c, i) => ({ id: `call_${i}`, type: "function", function: { name: c.name, arguments: c.arguments } })) };
    const turn2 = await postSse(ctx.api, { model: platform.key, tools: TOOLS, messages: [
      { role: "user", content: "用 bash 工具执行 echo sse-ok，只输出工具调用。" },
      toolCallsMessage,
      { role: "tool", tool_call_id: "call_0", content: out },
    ] });
    assert.equal(turn2.status, 200, turn2.text.slice(0, 200));
    const parsed2 = sseParts(turn2.text);
    assert.ok(parsed2.done, "最终轮缺 [DONE]");
    assert.ok(parsed2.content.length > 0, "最终轮无文本增量");
    assert.ok(parsed2.finish.includes("stop"), `finish=${JSON.stringify(parsed2.finish)}`);
    return `工具轮 chunk 拼接 ${parsed1.toolCalls.length} 个调用；最终轮增量 ${parsed2.content.length} 字符`;
  });

  // 8. tool_choice: none 不注入工具说明
  await scenario("S8 tool_choice=none 不注入工具说明", ctx, async () => {
    const res = await post(ctx.api, { model: platform.key, tools: TOOLS, tool_choice: "none", messages: [{ role: "user", content: "只回复两个字：收到" }] });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const message = res.json.choices[0].message;
    assert.equal(message.tool_calls, undefined, "tool_choice=none 仍返回了 tool_calls");
    assert.equal(res.json.choices[0].finish_reason, "stop");
    return `content=${JSON.stringify(String(message.content).slice(0, 30))}`;
  });

  // 9. 同平台并发请求串行
  await scenario("S9 同平台两个并发请求（整轮锁串行）", ctx, async () => {
    const startedAt = Date.now();
    const [a, b] = await Promise.all([
      post(ctx.api, { model: platform.key, messages: [{ role: "user", content: "只回复两个字：并发A" }] }),
      post(ctx.api, { model: platform.key, messages: [{ role: "user", content: "只回复两个字：并发B" }] }),
    ]);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(b.status, 200, JSON.stringify(b.json));
    const body = await ctx.page.evaluate(() => document.body.innerText || "");
    assert.ok(body.includes("并发A") && body.includes("并发B"), "两个问题未都出现在同一会话");
    return `耗时 ${Date.now() - startedAt}ms，两问都在页面上=${body.includes("并发A") && body.includes("并发B")}`;
  });

  // 10. 错误码
  await scenario("S10 错误码（未知模型 / 空 messages / 非法 tool_choice）", ctx, async () => {
    const unknown = await post(ctx.api, { model: "不存在的模型", messages: [{ role: "user", content: "hi" }] });
    assert.equal(unknown.status, 404, JSON.stringify(unknown.json));
    const empty = await post(ctx.api, { model: platform.key, messages: [] });
    assert.equal(empty.status, 400, JSON.stringify(empty.json));
    const badChoice = await post(ctx.api, {
      model: platform.key,
      tools: TOOLS,
      tool_choice: { type: "function", function: { name: "不存在的工具" } },
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(badChoice.status, 400, JSON.stringify(badChoice.json));
    return `未知模型=${unknown.status} 空 messages=${empty.status} 非法 tool_choice=${badChoice.status}`;
  });
} finally {
  await server?.close();
  await supervisor?.stop();
  // 浏览器留着（profile 里登录态继续复用），下次运行直接接管
  await rm(stateDir, { recursive: true, force: true });
}

console.log("\n==== 汇总 ====");
for (const item of results) console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name}${item.ok ? "" : `  → ${item.detail}`}`);
const failed = results.filter((item) => !item.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
// 显式退出：浏览器是 detached 起的，留着给下次复用；这里不等待任何句柄
process.exit(failed.length > 0 ? 1 : 0);
