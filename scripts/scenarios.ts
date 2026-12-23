/**
 * 场景定义：真实网页大模型网关的行为回归。
 *
 * 同一份场景跑两个地方：
 * - `scripts/smoke_newapi_scenarios.ts`：真机（New API 游乐场），烧额度，逐条跑。
 * - `tests/scenarios_e2e.test.ts`：离线 e2e（mock 网页 + 真 Chrome + 真 HTTP），进 `npm test`。
 *
 * 每个场景带 `script`（网页侧应依次给出的回答），只有 mock 用它；真机忽略。
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** 只暴露 bash：网页提示词是写死的 bash-only 说明。 */
export const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "bash",
      description: "执行 shell 命令并返回输出",
      parameters: { properties: { command: { type: "string" }, timeout: { type: "integer" } } },
    },
  },
];

export async function execTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name !== "bash") throw new Error(`只暴露 bash，却收到工具 ${name}`);
  const { stdout, stderr } = await run("bash", ["-lc", String(args.command ?? "")]);
  return `${stdout}${stderr}`.trim();
}

export interface ScenarioCtx {
  api: string;
  platform: string;
  /** 清空网页会话（真机用页面按钮，mock 直接清 DOM）。 */
  reset(): Promise<void>;
  /** 页面上所有文字，用于断言“两问都发出去了”。 */
  pageText(): Promise<string>;
}

export async function post(api: string, body: unknown): Promise<{ status: number; json: any }> {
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

export interface Scenario {
  id: string;
  name: string;
  /** 网页侧依次给出的回答（渐进式暴露：首轮复述 + 工具说明轮），mock 用。 */
  script: string[];
  run(ctx: ScenarioCtx): Promise<string>;
}

const bash = (command: string): string => "```bash\n" + JSON.stringify({ command }) + "\n```";

export const SCENARIOS: Scenario[] = [
  {
    id: "S1",
    name: "纯对话两轮（会话上下文）",
    script: ["第一轮完成", "第一轮完成"],
    async run(ctx) {
      const first = await post(ctx.api, { model: ctx.platform, messages: [{ role: "user", content: "请只回复四个字：第一轮完成" }] });
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.equal(first.json.choices[0].finish_reason, "stop");
      const answer1 = String(first.json.choices[0].message.content);
      const second = await post(ctx.api, {
        model: ctx.platform,
        messages: [
          { role: "user", content: "请只回复四个字：第一轮完成" },
          first.json.choices[0].message,
          { role: "user", content: "我上一句话是什么？原样引用。" },
        ],
      });
      assert.equal(second.status, 200, JSON.stringify(second.json));
      const answer2 = String(second.json.choices[0].message.content);
      assert.ok(answer2.length > 0, "第二轮无内容");
      assert.ok(answer2.includes("第一轮完成"), `第二轮没能引用上一句话：${JSON.stringify(answer2)}`);
      assert.ok(first.json.usage.prompt_tokens > 0, "usage.prompt_tokens 未估算");
      assert.ok(first.json.usage.total_tokens >= first.json.usage.prompt_tokens, "usage 字段自相矛盾");
      return `轮1=${JSON.stringify(answer1)} 轮2引用原话=true`;
    },
  },
  {
    id: "S2",
    name: "单工具闭环 bash",
    script: ["好的，下一轮给工具。", bash("uname -s"), "Linux"],
    async run(ctx) {
      const user = { role: "user", content: "用 bash 工具执行 uname -s，只输出工具调用。" };
      const turn1 = await post(ctx.api, { model: ctx.platform, tools: TOOLS, messages: [user] });
      assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
      const calls = turn1.json.choices[0].message.tool_calls ?? [];
      assert.ok(calls.length >= 1, "无 tool_calls");
      const results: Array<{ id: string; content: string }> = [];
      for (const call of calls) results.push({ id: call.id, content: await execTool(call.function.name, JSON.parse(call.function.arguments)) });
      const turn2 = await post(ctx.api, {
        model: ctx.platform,
        tools: TOOLS,
        messages: [user, turn1.json.choices[0].message, ...results.map((r) => ({ role: "tool", tool_call_id: r.id, content: r.content }))],
      });
      assert.equal(turn2.status, 200, JSON.stringify(turn2.json));
      assert.equal(turn2.json.choices[0].finish_reason, "stop");
      return `工具=${calls.map((c: any) => c.function.name).join(",")} 结果=${JSON.stringify(results[0]!.content)} 最终=${JSON.stringify(String(turn2.json.choices[0].message.content).slice(0, 40))}`;
    },
  },
  {
    id: "S3",
    name: "一次两个 bash 代码块 → 两个 tool_calls",
    script: ["好的。", bash("echo A") + "\n" + bash("cat /etc/hostname")],
    async run(ctx) {
      const turn1 = await post(ctx.api, {
        model: ctx.platform,
        tools: TOOLS,
        messages: [{ role: "user", content: "请在一次回复里输出两个 bash 代码块：第一个执行 echo A，第二个执行 cat /etc/hostname。不要输出其它文字。" }],
      });
      assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
      const calls = turn1.json.choices[0].message.tool_calls ?? [];
      assert.ok(calls.length >= 2, `期望≥2 个 tool_calls，实际 ${calls.length}`);
      const outputs: string[] = [];
      for (const call of calls) outputs.push(await execTool(call.function.name, JSON.parse(call.function.arguments)));
      return `tool_calls=${calls.length} 名称=${JSON.stringify(calls.map((c: any) => c.function.name))} 输出=${JSON.stringify(outputs.map((o) => o.slice(0, 20)))}`;
    },
  },
  {
    id: "S4",
    name: "三轮工具循环",
    script: ["好的，分三次。", bash("echo 1"), bash("echo 2"), bash("echo 3"), "三次都完成了"],
    async run(ctx) {
      const messages: any[] = [{ role: "user", content: "分三次调用 bash：第一次执行 echo 1，第二次执行 echo 2，第三次执行 echo 3。每次只输出一个 bash 代码块，等我回灌结果再继续。" }];
      const seen: string[] = [];
      for (let round = 1; round <= 3; round += 1) {
        const res = await post(ctx.api, { model: ctx.platform, tools: TOOLS, messages });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        const message = res.json.choices[0].message;
        const calls = message.tool_calls ?? [];
        assert.ok(calls.length >= 1, `第 ${round} 轮没有 tool_calls（finish=${res.json.choices[0].finish_reason}）`);
        messages.push(message);
        for (const call of calls) {
          const out = await execTool(call.function.name, JSON.parse(call.function.arguments));
          seen.push(out);
          messages.push({ role: "tool", tool_call_id: call.id, content: out });
        }
      }
      const final = await post(ctx.api, { model: ctx.platform, tools: TOOLS, messages });
      assert.equal(final.status, 200, JSON.stringify(final.json));
      assert.equal(final.json.choices[0].finish_reason, "stop", "收尾轮未给出最终文本");
      return `3 轮工具输出=${JSON.stringify(seen)} 最终=${JSON.stringify(String(final.json.choices[0].message.content).slice(0, 40))}`;
    },
  },
  {
    id: "S5",
    name: "大输出回灌（seq 1 300）",
    script: ["好的。", bash("seq 1 300"), "末行是 300"],
    async run(ctx) {
      const user = { role: "user", content: "用 bash 工具执行命令 seq 1 300，只输出工具调用。" };
      const turn1 = await post(ctx.api, { model: ctx.platform, tools: TOOLS, messages: [user] });
      assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
      const call = (turn1.json.choices[0].message.tool_calls ?? [])[0];
      assert.ok(call, "无 tool_calls");
      const out = await execTool(call.function.name, JSON.parse(call.function.arguments));
      assert.ok(out.length > 1000, `工具输出过短: ${out.length}`);
      const turn2 = await post(ctx.api, {
        model: ctx.platform,
        tools: TOOLS,
        messages: [user, turn1.json.choices[0].message, { role: "tool", tool_call_id: call.id, content: out }],
      });
      assert.equal(turn2.status, 200, JSON.stringify(turn2.json));
      const answer = String(turn2.json.choices[0].message.content);
      assert.ok(answer.length > 0, "无最终文本");
      return `工具输出 ${out.length} 字符 → 最终回答 ${answer.length} 字符，末行命中=${answer.includes("300")}`;
    },
  },
  {
    id: "S6",
    name: "正文与工具块混合（content + tool_calls）",
    script: ["好的。", "先说一句再调用。\n\n" + bash("echo hi")],
    async run(ctx) {
      const turn1 = await post(ctx.api, {
        model: ctx.platform,
        tools: TOOLS,
        messages: [{ role: "user", content: "先用一句话说明你要执行什么，然后输出一个 bash 工具块执行 echo hi。" }],
      });
      assert.equal(turn1.status, 200, JSON.stringify(turn1.json));
      const message = turn1.json.choices[0].message;
      const calls = message.tool_calls ?? [];
      assert.ok(calls.length >= 1, "无 tool_calls");
      return `tool_calls=${calls.length} content=${JSON.stringify(String(message.content ?? "").slice(0, 40))}`;
    },
  },
  {
    id: "S7",
    name: "SSE 工具轮与最终轮",
    script: ["好的。", bash("echo sse-ok"), "sse-ok"],
    async run(ctx) {
      const user = { role: "user", content: "用 bash 工具执行 echo sse-ok，只输出工具调用。" };
      const turn1 = await postSse(ctx.api, { model: ctx.platform, tools: TOOLS, messages: [user] });
      assert.equal(turn1.status, 200, turn1.text.slice(0, 200));
      const parsed1 = sseParts(turn1.text);
      assert.ok(parsed1.done, "缺 [DONE]");
      assert.ok(parsed1.toolCalls.length >= 1, "SSE 未产出 tool_calls");
      assert.ok(parsed1.finish.includes("tool_calls"), `finish_reason=${JSON.stringify(parsed1.finish)}`);
      const out = await execTool(parsed1.toolCalls[0]!.name, JSON.parse(parsed1.toolCalls[0]!.arguments));
      const toolCallsMessage = {
        role: "assistant",
        content: null,
        tool_calls: parsed1.toolCalls.map((c, i) => ({ id: `call_${i}`, type: "function", function: { name: c.name, arguments: c.arguments } })),
      };
      const turn2 = await postSse(ctx.api, {
        model: ctx.platform,
        tools: TOOLS,
        messages: [user, toolCallsMessage, { role: "tool", tool_call_id: "call_0", content: out }],
      });
      assert.equal(turn2.status, 200, turn2.text.slice(0, 200));
      const parsed2 = sseParts(turn2.text);
      assert.ok(parsed2.done, "最终轮缺 [DONE]");
      assert.ok(parsed2.content.length > 0, "最终轮无文本增量");
      assert.ok(parsed2.finish.includes("stop"), `finish=${JSON.stringify(parsed2.finish)}`);
      return `工具轮 chunk 拼接 ${parsed1.toolCalls.length} 个调用；最终轮增量 ${parsed2.content.length} 字符`;
    },
  },
  {
    id: "S8",
    name: "tool_choice=none 不注入工具说明",
    script: ["收到"],
    async run(ctx) {
      const res = await post(ctx.api, { model: ctx.platform, tools: TOOLS, tool_choice: "none", messages: [{ role: "user", content: "只回复两个字：收到" }] });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const message = res.json.choices[0].message;
      assert.equal(message.tool_calls, undefined, "tool_choice=none 仍返回了 tool_calls");
      assert.equal(res.json.choices[0].finish_reason, "stop");
      return `content=${JSON.stringify(String(message.content).slice(0, 30))}`;
    },
  },
  {
    id: "S9",
    name: "同平台两个并发请求（整轮锁串行）",
    script: ["并发A", "并发B"],
    async run(ctx) {
      const startedAt = Date.now();
      const [a, b] = await Promise.all([
        post(ctx.api, { model: ctx.platform, messages: [{ role: "user", content: "只回复两个字：并发A" }] }),
        post(ctx.api, { model: ctx.platform, messages: [{ role: "user", content: "只回复两个字：并发B" }] }),
      ]);
      assert.equal(a.status, 200, JSON.stringify(a.json));
      assert.equal(b.status, 200, JSON.stringify(b.json));
      const body = await ctx.pageText();
      assert.ok(body.includes("并发A") && body.includes("并发B"), "两个问题未都出现在同一会话");
      return `耗时 ${Date.now() - startedAt}ms，两问都在页面上=true`;
    },
  },
  {
    id: "S10",
    name: "错误码（未知模型 / 空 messages / 非法 tool_choice）",
    script: [],
    async run(ctx) {
      const unknown = await post(ctx.api, { model: "不存在的模型", messages: [{ role: "user", content: "hi" }] });
      assert.equal(unknown.status, 404, JSON.stringify(unknown.json));
      const empty = await post(ctx.api, { model: ctx.platform, messages: [] });
      assert.equal(empty.status, 400, JSON.stringify(empty.json));
      const badChoice = await post(ctx.api, {
        model: ctx.platform,
        tools: TOOLS,
        tool_choice: { type: "function", function: { name: "不存在的工具" } },
        messages: [{ role: "user", content: "hi" }],
      });
      assert.equal(badChoice.status, 400, JSON.stringify(badChoice.json));
      return `未知模型=${unknown.status} 空 messages=${empty.status} 非法 tool_choice=${badChoice.status}`;
    },
  },
];

/** 只跑指定场景：SCENARIO=S4（精确匹配 id，S1 不会误匹配 S10） */
export async function runScenarios(
  ctx: ScenarioCtx,
  opts: { only?: string; before?: (scenario: Scenario) => Promise<void> | void; log?: (line: string) => void } = {},
): Promise<Array<{ name: string; ok: boolean; detail: string }>> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const results: Array<{ name: string; ok: boolean; detail: string }> = [];
  for (const scenario of SCENARIOS) {
    if (opts.only && scenario.id !== opts.only) continue;
    const title = `${scenario.id} ${scenario.name}`;
    log(`\n=== ${title}`);
    try {
      await ctx.reset();
      await opts.before?.(scenario);
      const detail = await scenario.run(ctx);
      results.push({ name: title, ok: true, detail });
      log(`✔ ${title}: ${detail}`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      results.push({ name: title, ok: false, detail });
      log(`✖ ${title}: ${detail}`);
    }
  }
  return results;
}
