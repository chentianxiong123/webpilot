import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OpenAiServer } from "../src/server.ts";
import { UsageLedger, estimateTokens, estimateUsage } from "../src/usage.ts";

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

async function start(opts: { answer?: string; ledger?: UsageLedger } = {}) {
  const prompts: Array<{ platform: string; text: string }> = [];
  const server = new OpenAiServer({
    backend: {
      models: () => ["mock"],
      ask: async (platform, text) => {
        prompts.push({ platform, text });
        return { answer: opts.answer ?? "好的" };
      },
    },
    port: 0,
    ...(opts.ledger ? { usage: opts.ledger } : {}),
  });
  const base = await server.listen();
  return { base, server, prompts };
}

async function post(base: string, body: unknown): Promise<Response> {
  return await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("usage: 估算口径（汉字 1 字 1 token，其余 2 字 1 token，保底 1）", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("你好"), 2);
  assert.equal(estimateTokens("abcdef"), 3);
  assert.equal(estimateTokens("你好abc"), 3);
  assert.equal(estimateTokens(" "), 1);
  const usage = estimateUsage("你好", "abcdef");
  assert.deepEqual(usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
});

test("usage: 账本累计总账与按平台分项", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-usage-"));
  try {
    const ledger = new UsageLedger(dir);
    await ledger.record("mock", { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
    await ledger.record("mock", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 });
    await ledger.record("other", { prompt_tokens: 4, completion_tokens: 0, total_tokens: 4 });
    const data = await ledger.read();
    assert.equal(data.message_count, 6);
    assert.equal(data.tokens_in, 7);
    assert.equal(data.tokens_out, 4);
    assert.deepEqual(data.by_platform.mock, { message_count: 4, tokens_in: 3, tokens_out: 4 });
    assert.deepEqual(data.by_platform.other, { message_count: 2, tokens_in: 4, tokens_out: 0 });
    // 落盘可读回
    const onDisk = JSON.parse(await readFile(join(dir, "usage.json"), "utf8"));
    assert.equal(onDisk.tokens_in, 7);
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
    assert.deepEqual(body.usage, expected);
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
    assert.equal(prompts.length, 2); // 首轮身份 + 二轮工具，没有第三次重发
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
    const toolsMessage = prompts[1]!.text;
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

test("server: stream 合成 SSE 用响应头标明，include_usage 时带 usage", async () => {
  const { base, server } = await start({ answer: "你好" });
  try {
    const res = await post(base, {
      model: "mock",
      messages: [{ role: "user", content: "问" }],
      stream: true,
      stream_options: { include_usage: true },
    });
    assert.equal(res.headers.get("x-webpilot-stream"), "synthetic");
    const text = await res.text();
    assert.match(text, /data: \[DONE\]/);
    const last = text.trim().split("\n\n").at(-2)!;
    const chunk = JSON.parse(last.replace(/^data: /, ""));
    assert.ok(chunk.usage.prompt_tokens > 0);
  } finally {
    await server.close();
  }
});
