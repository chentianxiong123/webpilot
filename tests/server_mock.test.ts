import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiServer, buildPagePrompt } from "../src/server.ts";
import { RateLimitError } from "../src/errors.ts";

async function start(opts: { token?: string; rateLimit?: boolean; answer?: string } = {}) {
  const prompts: Array<{ platform: string; text: string }> = [];
  const server = new OpenAiServer({
    backend: {
      models: () => ["mock", "mock2"],
      ask: async (platform, text) => {
        prompts.push({ platform, text });
        if (opts.rateLimit) throw new RateLimitError("cooling");
        return { answer: opts.answer ?? `answer:${text}`, cid: "c1", url: "http://mock/chat/c1" };
      },
    },
    ...(opts.token ? { token: opts.token } : {}),
    port: 0,
  });
  const base = await server.listen();
  return { base, server, prompts };
}

const tools = [
  {
    type: "function" as const,
    function: {
      name: "Bash",
      parameters: { properties: { command: { type: "string" as const }, timeout: { type: "integer" as const } } },
    },
  },
];

test("server: /health /v1/models", async () => {
  const { base, server } = await start();
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    const models = await (await fetch(`${base}/v1/models`)).json() as any;
    assert.equal(models.object, "list");
    assert.deepEqual(models.data.map((m: any) => m.id), ["mock", "mock2"]);
  } finally {
    await server.close();
  }
});

test("server: 非流式最终回答", async () => {
  const { base, server, prompts } = await start({ answer: "最终回答" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "你好" }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.object, "chat.completion");
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.equal(body.choices[0].message.content, "最终回答");
    assert.equal(body.choices[0].message.tool_calls, undefined);
    assert.deepEqual(prompts, [{ platform: "mock", text: "你好" }]);
  } finally {
    await server.close();
  }
});

test("server: 网页工具块 → assistant tool_calls 交给外部客户端，不写回内容", async () => {
  const { base, server, prompts } = await start({
    answer: "先执行\n```Bash\n{\"command\":\"echo hi\",\"timeout\":5}\n```\n\n说明",
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", tools, messages: [{ role: "user", content: "执行命令" }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.content, "先执行\n\n说明");
    assert.equal(body.choices[0].message.tool_calls.length, 1);
    const call = body.choices[0].message.tool_calls[0];
    assert.equal(call.type, "function");
    assert.equal(call.function.name, "Bash");
    assert.deepEqual(JSON.parse(call.function.arguments), { command: "echo hi", timeout: 5 });
    // 渐进式暴露：第 1 轮只发用户的话 + 身份/深度思考提示（不带工具），
    // 第 2 轮自动发工具清单 + 只认 markdown 的提醒（网页模型不知道 OpenAI schema）
    assert.equal(prompts.length, 2);
    assert.match(prompts[0]!.text, /^执行命令\n\n你是这个平台上的编程助手/);
    assert.match(prompts[0]!.text, /这一轮还没有给你工具/);
    assert.match(prompts[0]!.text, /想清楚/);
    assert.doesNotMatch(prompts[0]!.text, /\bpi\b/i);
    assert.doesNotMatch(prompts[0]!.text, /Bash：/);
    assert.match(prompts[1]!.text, /^你是一个 coding assistant/);
    assert.match(prompts[1]!.text, /Bash：/);
    assert.match(prompts[1]!.text, /command（/);
    assert.match(prompts[1]!.text, /只认 markdown 代码块/);
    assert.doesNotMatch(prompts[1]!.text, /工具 Bash|key=value|"command"/);
  } finally {
    await server.close();
  }
});

test("server: 单一 tool 结果用自然语言 + 代码块回灌网页", async () => {
  const { base, server, prompts } = await start({ answer: "最终回答" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: "执行" },
          { role: "assistant", content: null, tool_calls: [
            { id: "call_1", type: "function", function: { name: "Bash", arguments: "{\"command\":\"ls\"}" } },
          ] },
          { role: "tool", tool_call_id: "call_1", content: "file.txt" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.equal(body.choices[0].message.content, "最终回答");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!.text, /^刚才你调用了一次工具，下面是它的结果。/);
    assert.match(prompts[0]!.text, /Bash 的结果：/);
    assert.match(prompts[0]!.text, /```\nfile\.txt\n```/);
    assert.doesNotMatch(prompts[0]!.text, /\[工具结果|id=call_1/);
  } finally {
    await server.close();
  }
});

test("server: 多 tool 结果用自然语言合并回灌", async () => {
  const multi = buildPagePrompt([
    { role: "user", content: "初始" },
    { role: "tool", tool_call_id: "call_1", content: "one" },
    { role: "tool", tool_call_id: "call_2", content: [{ type: "text", text: "two" }] },
  ]);
  assert.match(multi, /^刚才你调用了 2 次工具，下面是它们各自的结果。/);
  assert.match(multi, /一个工具的结果：\n\n```\none\n```/);
  assert.match(multi, /一个工具的结果：\n\n```\ntwo\n```/);
  assert.doesNotMatch(multi, /\[工具结果|id=/);
  const { base, server, prompts } = await start({ answer: "合并完成" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: "初始" },
          { role: "assistant", content: null, tool_calls: [
            { id: "call_1", type: "function", function: { name: "Read", arguments: "{}" } },
            { id: "call_2", type: "function", function: { name: "Read", arguments: "{}" } },
          ] },
          { role: "tool", tool_call_id: "call_1", content: "one" },
          { role: "tool", tool_call_id: "call_2", content: "two" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].message.content, "合并完成");
    assert.match(prompts[0]!.text, /^刚才你调用了 2 次工具/);
    assert.match(prompts[0]!.text, /Read 的结果：/);
    assert.match(prompts[0]!.text, /```\none\n```/);
    assert.match(prompts[0]!.text, /```\ntwo\n```/);
    assert.doesNotMatch(prompts[0]!.text, /\[工具结果|id=call/);
  } finally {
    await server.close();
  }
});

test("server: SSE 流式 + tool_calls 增量 + include_usage + [DONE]", async () => {
  const { base, server } = await start({ answer: "```Bash\n{\"command\":\"echo hi\"}\n```" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        stream: true,
        stream_options: { include_usage: true },
        tools,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /chat\.completion\.chunk/);
    assert.match(text, /"tool_calls"/);
    assert.match(text, /"name":"Bash"/);
    assert.match(text, /"arguments":"\{\\"command\\":\\"echo hi\\"\}"/);
    assert.match(text, /"finish_reason":"tool_calls"/);
    assert.match(text, /"usage":\{/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await server.close();
  }
});

test("server: SSE 最终回答流式", async () => {
  const { base, server } = await start({ answer: "流式回答" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    const text = await res.text();
    assert.match(text, /"content":"流式回答"/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /data: \[DONE\]/);
  } finally {
    await server.close();
  }
});

test("server: token 鉴权", async () => {
  const { base, server } = await start({ token: "secret" });
  try {
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer wrong" } })).status, 401);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { authorization: "Bearer secret" } })).status, 200);
  } finally {
    await server.close();
  }
});

test("server: 非法请求/未知模型/未知路由明确报错", async () => {
  const { base, server } = await start();
  try {
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/v1/chat/completions`, { method: "POST", body: "{oops" })).status, 400);
    const badMessages = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "mock", messages: "x" }),
    });
    assert.equal(badMessages.status, 400);
    const unknown = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "nope", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(unknown.status, 404);
    const noUser = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "assistant", content: "x" }] }),
    });
    assert.equal(noUser.status, 400);
  } finally {
    await server.close();
  }
});

test("server: RateLimitError → 429", async () => {
  const { base, server } = await start({ rateLimit: true });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(res.status, 429);
  } finally {
    await server.close();
  }
});
