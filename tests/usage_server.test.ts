import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenAiServer } from "../src/server.ts";
import { UsageLedger, estimateTokens, estimateUsage } from "../src/usage.ts";
import { SessionPool } from "../src/sessions.ts";

const bashTool = {
  type: "function" as const,
  function: {
    name: "bash",
    description: "执行 shell 命令",
    parameters: { properties: { command: { type: "string" as const } } },
  },
};

const editTool = {
  type: "function" as const,
  function: {
    name: "edit",
    description: "改文件",
    parameters: { properties: { path: { type: "string" as const } } },
  },
};

async function start(opts: {
    answer?: string;
    ledger?: UsageLedger;
    setup?: { identity: boolean; tools: boolean; turns?: number };
  } = {}) {
  const prompts: Array<{ platform: string; text: string; sessionId?: string | undefined }> = [];
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      ask: async (platform, text, _stage, sessionId) => {
        prompts.push({ platform, text, sessionId });
        return { answer: opts.answer ?? "好的" };
      },
      ...(opts.setup
        ? {
          setupState: async () => ({
            identity: opts.setup!.identity,
            tools: opts.setup!.tools,
            turns: opts.setup!.turns ?? (opts.setup!.tools ? 2 : opts.setup!.identity ? 1 : 0),
          }),
        }
        : {}),
    },
    port: 0,
    ...(opts.ledger ? { usage: opts.ledger } : {}),
  });
  const base = await server.listen();
  return { base, server, prompts };
}

async function post(base: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("usage: 估算口径（汉字 1.22 字 1 token，其余 1.6 字 1 token，保底 1）", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("你好"), 1);
  assert.equal(estimateTokens("abcdef"), 3);
  assert.equal(estimateTokens("你好abc"), 3);
  assert.equal(estimateTokens(" "), 1);
  const usage = estimateUsage("你好", "abcdef");
  assert.deepEqual(usage, { prompt_tokens: 1, completion_tokens: 3, total_tokens: 4, fresh_tokens: 1, cached_tokens: 0 });
});

test("usage: 账本累计总账与按平台分项", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-usage-"));
  try {
    const ledger = new UsageLedger(dir);
    await ledger.record("mock", { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
    await ledger.record("mock", { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12, cached_tokens: 10, fresh_tokens: 1 });
    await ledger.record("other", { prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 });
    const data = await ledger.read();
    assert.equal(data.message_count, 6);
    assert.equal(data.tokens_in, 17);
    assert.equal(data.tokens_out, 4);
    assert.equal(data.tokens_cached, 10);
    assert.equal(data.tokens_fresh, 7);
    // 不变量：计费输入 = 缓存 + 新鲜
    assert.equal(data.tokens_in, data.tokens_cached + data.tokens_fresh);
    assert.deepEqual(data.by_platform.mock, { message_count: 4, tokens_in: 13, tokens_cached: 10, tokens_fresh: 3, tokens_out: 4 });
    assert.deepEqual(data.by_platform.other, { message_count: 2, tokens_in: 4, tokens_cached: 0, tokens_fresh: 4, tokens_out: 0 });
    // 落盘可读回
    const onDisk = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
    assert.equal(onDisk.tokens_in, 17);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("usage: 写账本失败不抛，只记 errors.jsonl", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-usage-bad-"));
  try {
    // usage.json 是个目录 → 原子写 rename 必然失败
    await mkdir(join(dir, "usage.json"), { recursive: true });
    await writeFile(join(dir, "usage.json", "keep"), "x");
    const ledger = new UsageLedger(dir);
    await ledger.record("mock", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
    const errors = await readFile(join(dir, "errors.jsonl"), "utf8");
    assert.match(errors, /mock/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("server: usage 按实际发给网页的文本估算，并写进账本", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-usage-srv-"));
  const ledger = new UsageLedger(dir);
  const { base, server, prompts } = await start({ answer: "你好", ledger });
  try {
    const res = await post(base, { model: "mock", messages: [{ role: "user", content: "问" }] });
    const body = await res.json() as any;
    const expected = estimateUsage(prompts[0]!.text, "你好");
    // 线上格式只给 OpenAI 三个标准字段（缓存走 prompt_tokens_details，这里没有前缀所以不出现）
    assert.deepEqual(body.usage, {
      prompt_tokens: expected.prompt_tokens,
      completion_tokens: expected.completion_tokens,
      total_tokens: expected.total_tokens,
    });
    assert.ok(body.usage.prompt_tokens > 0);
    const data = await ledger.read();
    assert.equal(data.tokens_in, expected.prompt_tokens);
    assert.equal(data.by_platform.mock?.tokens_out, expected.completion_tokens);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("server: tool_choice=required 但没输出工具调用 → 明确 400，不重发", async () => {
  const { base, server, prompts } = await start({ answer: "我就不调用工具" });
  try {
    const res = await post(base, {
      model: "mock",
      messages: [{ role: "user", content: "干活" }],
      tools: [bashTool],
      tool_choice: "required",
    });
    assert.equal(res.status, 400);
    const body = await res.json() as any;
    assert.match(body.error.message, /tool_choice=required/);
    assert.equal(prompts.length, 1); // 首轮身份+工具说明一轮发完，没有第二次重发
  } finally {
    await server.close();
  }
});

test("server: tool_choice 指定函数时只暴露这一个工具", async () => {
  const { base, server, prompts } = await start({ answer: "```edit\n{\"path\":\"a\"}\n```" });
  try {
    const res = await post(base, {
      model: "mock",
      messages: [{ role: "user", content: "改文件" }],
      tools: [bashTool, editTool],
      tool_choice: { type: "function", function: { name: "edit" } },
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "edit");
    const toolsMessage = prompts[0]!.text;
    assert.match(toolsMessage, /edit/);
    assert.doesNotMatch(toolsMessage, /bash/);
  } finally {
    await server.close();
  }
});

test("server: tool_choice 指定的工具不在 tools 里 → 400", async () => {
  const { base, server } = await start();
  try {
    const res = await post(base, {
      model: "mock",
      messages: [{ role: "user", content: "x" }],
      tools: [bashTool],
      tool_choice: { type: "function", function: { name: "nope" } },
    });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).error.message, /不在 tools 里/);
  } finally {
    await server.close();
  }
});

test("server: stream SSE 用响应头标明 live，include_usage 时带 usage", async () => {
  const { base, server } = await start({ answer: "你好" });
  try {
    const res = await post(base, {
      model: "mock",
      messages: [{ role: "user", content: "问" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    assert.equal(res.headers.get("x-webpilot-stream"), "live");
    const text = await res.text();
    assert.match(text, /data: \[DONE\]/);
    const last = text.trim().split("\n\n").at(-2)!;
    const chunk = JSON.parse(last.replace(/^data: /, ""));
    assert.ok(chunk.usage.prompt_tokens > 0);
  } finally {
    await server.close();
  }
});

test("渐进式暴露：会话里还没发过设定 → 一轮发身份+工具说明", async () => {
  const { base, server, prompts } = await start({ setup: { identity: false, tools: false } });
  try {
    const res = await post(base, { model: "mock", tools: [bashTool], messages: [{ role: "user", content: "看下当前目录" }] });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.text.includes("看下当前目录"), "第一轮要带用户的话");
    assert.ok(prompts[0]!.text.includes("乐于助人的软件工程助手"), "第一轮要带身份提示");
    assert.ok(prompts[0]!.text.includes("好的，给你工具：bash"), "第一轮要带 bash 说明");
  } finally {
    await server.close();
  }
});

test("渐进式暴露：身份发过、工具没发过 → 只补工具说明，不重复自我介绍", async () => {
  const { base, server, prompts } = await start({ setup: { identity: true, tools: false } });
  try {
    const res = await post(base, { model: "mock", tools: [bashTool], messages: [{ role: "user", content: "看下当前目录" }] });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.text.includes("好的，给你工具：bash"));
    assert.ok(!prompts[0]!.text.includes("乐于助人的软件工程助手"), "不该再重复身份提示");
  } finally {
    await server.close();
  }
});

test("渐进式暴露：设定都发过 → 只发用户的话（同一会话不重复设定）", async () => {
  const { base, server, prompts } = await start({ setup: { identity: true, tools: true } });
  try {
    const res = await post(base, { model: "mock", tools: [bashTool], messages: [{ role: "user", content: "再看看 /etc" }] });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]!.text, "再看看 /etc");
  } finally {
    await server.close();
  }
});

test("渐进式暴露：工具结果回灌永远只发结果，不带设定", async () => {
  const { base, server, prompts } = await start({ setup: { identity: true, tools: true } });
  try {
    const res = await post(base, {
      model: "mock",
      tools: [bashTool],
      messages: [
        { role: "user", content: "跑一下" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "ok" },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0]!.text.startsWith("bash 的结果："), prompts[0]!.text);
    assert.ok(!prompts[0]!.text.includes("给你工具"));
  } finally {
    await server.close();
  }
});

test("usage: 缓存前缀计入 prompt（网页模型每轮重读整段对话）", () => {
  const usage = estimateUsage("新的一句话", "回答", 12376);
  assert.equal(usage.cached_tokens, 12376);
  assert.equal(usage.prompt_tokens, 12376 + estimateTokens("新的一句话"));
  assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens);
  // 没有前缀时缓存就是 0，新鲜输入 = 全部
  const plain = estimateUsage("你好", "好");
  assert.equal(plain.cached_tokens, 0);
  assert.equal(plain.fresh_tokens, estimateTokens("你好"));
  assert.equal(plain.prompt_tokens, plain.fresh_tokens);
});

test("usage: 响应里带 prompt_tokens_details.cached_tokens（New API 的「缓存↓」）", async () => {
  const prompts: string[] = [];
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      ask: async (_platform, text) => {
        prompts.push(text);
        return { answer: "好的", cachedTokens: 500 };
      },
      setupState: async () => ({ identity: true, tools: true, turns: 5 }),
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    const res = await post(base, { model: "mock", messages: [{ role: "user", content: "hi" }] });
    const body = await res.json() as any;
    assert.equal(body.usage.prompt_tokens_details.cached_tokens, 500);
    assert.equal(body.usage.prompt_tokens, 500 + estimateTokens(prompts[0]!));
  } finally {
    await server.close();
  }
});

test("usage: 老账本没有 tokens_cached 字段也能读（补 0，不崩）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-usage-old-"));
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "usage.json"), JSON.stringify({
      message_count: 4, tokens_in: 10, tokens_out: 6,
      by_platform: { mock: { message_count: 4, tokens_in: 10, tokens_out: 6 } },
    }));
    const data = await new UsageLedger(dir).read();
    assert.equal(data.tokens_cached, 0);
    assert.equal(data.tokens_fresh, 10);
    assert.equal(data.by_platform.mock!.tokens_cached, 0);
    assert.equal(data.by_platform.mock!.tokens_in, 10);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("usage: 按会话分项（对应老项目 sessions.json 的每会话用量）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-usage-conv-"));
  try {
    const ledger = new UsageLedger(dir);
    await ledger.record("mock", { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, cached_tokens: 90, fresh_tokens: 10 }, "cid-a");
    await ledger.record("mock", { prompt_tokens: 220, completion_tokens: 20, total_tokens: 240, cached_tokens: 210, fresh_tokens: 10 }, "cid-a");
    await ledger.record("mock", { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10, cached_tokens: 0, fresh_tokens: 5 }, "cid-b");
    const data = await ledger.read();
    assert.deepEqual(data.by_conversation["cid-a"], { message_count: 4, tokens_in: 320, tokens_cached: 300, tokens_fresh: 20, tokens_out: 30 });
    assert.deepEqual(data.by_conversation["cid-b"], { message_count: 2, tokens_in: 5, tokens_cached: 0, tokens_fresh: 5, tokens_out: 5 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sessions: 会话池——逐轮流水自己累计，设定状态自己记", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-tr-"));
  try {
    const pool = new SessionPool(dir);
    assert.equal(await pool.get("mock"), null);
    const begin = await pool.begin("mock", { cid: "c1", url: "u1" });
    assert.deepEqual(begin.setup, { identity: false, tools: false });
    assert.equal(begin.context_tokens, 0);

    await pool.markSetup("mock", { identity: true });
    await pool.recordTurn("mock", { cid: "c1", url: "u1", sent: "第一问", answer: "第一答", title: "第一问" });
    const one = (await pool.get("mock"))!;
    assert.equal(one.turns, 1);
    assert.equal(one.calls, 1);
    assert.equal(one.title, "第一问");
    assert.equal(one.sent_tokens, estimateTokens("第一问"));
    assert.equal(one.answer_tokens, estimateTokens("第一答"));
    assert.equal(one.context_tokens, one.sent_tokens + one.answer_tokens);
    assert.deepEqual(one.setup, { identity: true, tools: false });
    assert.equal(one.log[0]!.sent_chars, 3);

    await pool.recordTurn("mock", { cid: "c1", url: "u1", sent: "第二问", answer: "第二答" });
    const two = (await pool.get("mock"))!;
    assert.equal(two.turns, 2);
    assert.equal(two.context_tokens, one.context_tokens + estimateTokens("第二问") + estimateTokens("第二答"));
    assert.equal(two.title, "第一问", "标题取首轮，不覆盖");

    // 换会话/清空 → 一切归零（设定要重发、上下文从头记）
    const reset = await pool.begin("mock", { cid: "c2" });
    assert.equal(reset.context_tokens, 0);
    assert.equal(reset.turns, 0);
    assert.equal(reset.log.length, 0);
    assert.equal(reset.cid, "c2");
    assert.deepEqual(reset.setup, { identity: false, tools: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sessions: 流水只保留最近 200 轮，累计值不受影响", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-tr-cap-"));
  try {
    const store = new SessionPool(dir);
    for (let i = 0; i < 205; i += 1) await store.recordTurn("mock", { cid: "c1", url: "u1", sent: "问", answer: "答" });
    const data = (await store.get("mock"))!;
    assert.equal(data.turns, 205);
    assert.equal(data.log.length, 200);
    assert.equal(data.context_tokens, 205 * (estimateTokens("问") + estimateTokens("答")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("会话粘性：x-session-id 原样传给后端（pi 的 openrouter 亲和格式）", async () => {
  const { base, server, prompts } = await start({ setup: { identity: true, tools: true } });
  try {
    await post(base, { model: "mock", messages: [{ role: "user", content: "一" }] }, { "x-session-id": "sid-abc" });
    await post(base, { model: "mock", messages: [{ role: "user", content: "二" }] }, { "x-session-id": "sid-abc" });
    await post(base, { model: "mock", messages: [{ role: "user", content: "三" }] });
    assert.deepEqual(prompts.map((item) => item.sessionId), ["sid-abc", "sid-abc", undefined]);
  } finally {
    await server.close();
  }
});

test("轮数 ≥2 时即便设定标记是未发，也不再重发设定（回归：中途重复发工具说明）", async () => {
  const { base, server, prompts } = await start({ setup: { identity: false, tools: false, turns: 3 } });
  try {
    const res = await post(base, {
      model: "mock",
      tools: [bashTool],
      messages: [{ role: "user", content: "看下当前目录" }],
    });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1, "只发用户的话");
    assert.equal(prompts[0]!.text, "看下当前目录");
    assert.ok(!prompts[0]!.text.includes("这一轮还没有工具"), "不许再自我介绍");
    assert.ok(!prompts[0]!.text.includes("好的，给你工具："), "不许再发工具说明");
  } finally {
    await server.close();
  }
});

test("轮数 0→1 发身份+工具说明（一轮发完设定）", async () => {
  const first = await start({ setup: { identity: false, tools: false, turns: 0 } });
  try {
    await post(first.base, { model: "mock", tools: [bashTool], messages: [{ role: "user", content: "问题" }] });
    assert.equal(first.prompts.length, 1, "0→1 身份+工具说明合并一轮");
    assert.ok(first.prompts[0]!.text.includes("乐于助人的软件工程助手"), "带身份");
    assert.ok(first.prompts[0]!.text.includes("好的，给你工具：bash"), "带工具说明");
  } finally {
    await first.server.close();
  }
  const second = await start({ setup: { identity: true, tools: false, turns: 1 } });
  try {
    await post(second.base, { model: "mock", tools: [bashTool], messages: [{ role: "user", content: "问题" }] });
    assert.equal(second.prompts.length, 1);
    assert.ok(second.prompts[0]!.text.includes("好的，给你工具："), "旧会话迁移只补工具说明");
  } finally {
    await second.server.close();
  }
});
