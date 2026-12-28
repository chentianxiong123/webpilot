import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiServer, buildPagePrompt } from "../src/server.ts";
import { BrowserError, CaptchaError, LoginExpiredError, RateLimitError, SessionLostError, WebPilotError } from "../src/errors.ts";

async function start(
  opts: {
    token?: string;
    rateLimit?: boolean;
    answer?: string;
    fail?: Error;
    answers?: string[];
    answersFor?: (text: string) => string;
    setupTurns?: number;
    /** 让假后端把回答当增量吐一次（模拟真流式） */
    streaming?: boolean;
  } = {},
) {
  const prompts: Array<{ platform: string; text: string }> = [];
  const calls: Array<{ text: string }> = [];
  let turns = opts.setupTurns ?? 0;
  const queue = [...(opts.answers ?? [])];
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock", "mock2"],
      setupState: async () => ({ identity: turns >= 1, tools: turns >= 2, turns }),
      ask: async (platform, text, _stage, _sessionId, askOpts) => {
        prompts.push({ platform, text });
        calls.push({ text });
        if (opts.rateLimit) throw new RateLimitError("cooling", 30);
        if (opts.fail) throw opts.fail;
        const answer = opts.answersFor ? opts.answersFor(text) : (queue.shift() ?? opts.answer ?? `answer:${text}`);
        // 模拟真流式：把整段回答当一次增量吐出去
        if (opts.streaming) askOpts?.onDelta?.("", answer);
        return { answer, cid: "c1", url: "http://mock/chat/c1" };
      },
    },
    ...(opts.token ? { token: opts.token } : {}),
    port: 0,
  });
  const base = await server.listen();
  return {
    base, server, prompts, calls,
    setTurns: (n: number) => { turns = n; },
  };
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
    answer: "先执行\n```Bash\necho hi\n```\n\n说明",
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
    assert.deepEqual(JSON.parse(call.function.arguments), { command: "echo hi" });
    // 渐进式暴露：第 1 轮一次性发 用户的话 + 身份 + 工具说明（合并一轮）。
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!.text, /^执行命令\n\n你帮我忙。/);
    assert.doesNotMatch(prompts[0]!.text, /想清楚/);
    assert.doesNotMatch(prompts[0]!.text, /\bpi\b/i);
    assert.match(prompts[0]!.text, /好的，给你工具：bash/);
    assert.match(prompts[0]!.text, /bash 是在当前工作目录执行 shell 命令的/);
    assert.match(prompts[0]!.text, /语言标记写 bash/);
    assert.match(prompts[0]!.text, /按刚才的任务继续/);
    assert.match(prompts[0]!.text, /写几个 bash 代码块/);
    assert.doesNotMatch(prompts[0]!.text, /Read：|Write：|Edit：|Bash：/);
    assert.doesNotMatch(prompts[0]!.text, /coding assistant/);
    assert.doesNotMatch(prompts[0]!.text, /一律不算|工具 Bash|key=value/);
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
    assert.deepEqual(prompts, [{ platform: "mock", text: "Bash 的结果：\n\n```\nfile.txt\n```" }]);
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
  assert.equal(multi, "一个工具的结果：\n\n```\none\n```\n\n一个工具的结果：\n\n```\ntwo\n```");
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
    assert.equal(prompts[0]!.text, "Read 的结果：\n\n```\none\n```\n\nRead 的结果：\n\n```\ntwo\n```");
  } finally {
    await server.close();
  }
});

test("server: SSE 流式 + tool_calls 增量 + include_usage + [DONE]", async () => {
  const { base, server } = await start({ answer: "```Bash\necho hi\n```" });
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

test("server: 失败路径明确报错（缺 tab/验证码/掉登录/会话丢失/未知错误）", async () => {
  const cases: Array<{ error: Error; status: number; needle: string }> = [
    // 网页侧失败按 500（学老项目错误契约：不是客户端请求错了，不伪装成 4xx）
    { error: new BrowserError("平台 mock 没有打开的 tab"), status: 500, needle: "没有打开的 tab" },
    { error: new CaptchaError("出现验证码"), status: 500, needle: "验证码" },
    { error: new LoginExpiredError("登录已掉"), status: 500, needle: "登录" },
    { error: new SessionLostError("会话已丢失"), status: 500, needle: "会话" },
    { error: new Error("boom"), status: 500, needle: "boom" },
  ];
  for (const item of cases) {
    const { base, server } = await start({ fail: item.error });
    try {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
      });
      assert.equal(res.status, item.status, item.error.name);
      const body = await res.json() as any;
      assert.match(String(body.error?.message ?? ""), new RegExp(item.needle));
      assert.equal(body.error?.type, item.status === 500 ? "server_error" : "invalid_request_error");
    } finally {
      await server.close();
    }
  }
});

test("server: 渐进式暴露第一轮失败也走错误映射（不返回半截响应）", async () => {
  const prompts: string[] = [];
  let calls = 0;
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      ask: async (_platform, text) => {
        prompts.push(text);
        calls += 1;
        if (calls === 1) throw new CaptchaError("第一轮弹验证码");
        return { answer: "好的", cid: "c1", url: "http://mock/chat/c1" };
      },
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", tools, messages: [{ role: "user", content: "查状态" }] }),
    });
    assert.equal(res.status, 500, "验证码是网页侧失败，不是客户端请求错");
    const body = await res.json() as any;
    assert.match(String(body.error?.message ?? ""), /验证码/);
    assert.equal(prompts.length, 1);
  } finally {
    await server.close();
  }
});

const FOREIGN = '好的<tool_call>{"name":"Bash","arguments":{"command":"ls"}}</tool_call>';
const GOOD = '```Bash\nls\n```';

test("server: 模型自己发明工具调用语法 → 先往网页里纠正一句，纠正后正常", async () => {
  const { base, server, prompts } = await start({
    answersFor: (text) => {
      if (text.includes("别用 <tool_call>")) return GOOD; // 纠正后按协议来
      if (text.includes("好的，给你工具：")) return FOREIGN; // 真正要回答的那轮跑偏
      return "收到"; // 首轮身份复述
    },
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", tools, messages: [{ role: "user", content: "列目录" }] }),
    });
    assert.equal(res.status, 200, "纠正一次就对了，不该甩错误给客户端");
    const body = await res.json() as any;
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "Bash");
    assert.match(prompts.at(-1)!.text, /别用 <tool_call> 这种写法/, "最后一句应该是纠正");
    assert.equal(prompts.filter((item) => item.text.includes("别用 <tool_call>")).length, 1, "只纠正一次");
  } finally {
    await server.close();
  }
});

test("server: 纠正一次还跑偏 → 400 PROTOCOL_VIOLATION，不无限重发", async () => {
  const { base, server, prompts } = await start({
    answersFor: (text) => {
      if (text.includes("别用 <tool_call>") || text.includes("好的，给你工具：")) return FOREIGN;
      return "收到";
    },
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", tools, messages: [{ role: "user", content: "列目录" }] }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as any;
    assert.match(body.error.message, /PROTOCOL_VIOLATION/);
    assert.equal(prompts.filter((item) => item.text.includes("别用 <tool_call>")).length, 1, "只纠正一次，不许死循环");
  } finally {
    await server.close();
  }
});

test("server: 有合法代码块调用、只是混了外来语法 → 正常返回，不拦", async () => {
  const { base, server } = await start({
    answer: '执行\n```Bash\nls\n```\n（顺带一提 <tool_call> 是别的格式）',
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", tools, messages: [{ role: "user", content: "列目录" }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.tool_calls[0].function.name, "Bash");
  } finally {
    await server.close();
  }
});

const summarizerSystem = "You are a context summarization assistant. Summarize the conversation.";

function compactionBody(text = "Here is the conversation to summarize:\n\nuser: 你好\nassistant: 收到"): string {
  return JSON.stringify({
    model: "mock",
    messages: [
      { role: "system", content: summarizerSystem },
      { role: "user", content: text },
    ],
  });
}

test("server: x-session-id 脏值直接 400（不许把垃圾写进账本）", async () => {
  const { base, server, prompts } = await start({ answer: "好" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "bad id/../etc" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "你好" }] }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json() as any).error.message, /x-session-id 不合法/);
    assert.equal(prompts.length, 0, "脏 id 不许往网页里发");
  } finally {
    await server.close();
  }
});

test("server: 所有错误强制停——x-should-retry: false，不写 retry-after，message 不带可重试模式词", async () => {
  // 429：冷却 → 失败态，不给退避依据
  const { base, server } = await start({ rateLimit: true });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("x-should-retry"), "false", "强制不重试");
    assert.equal(res.headers.get("retry-after"), null, "不写 retry-after");
    const body = await res.json() as any;
    assert.equal(body.error.code, "RATE_LIMIT");
    assert.ok(!/server.?error|rate.?limit|too many requests|overloaded|timeout/i.test(body.error.message),
      "message 不带可重试模式词");
  } finally {
    await server.close();
  }

  // 500：网页侧失败 → 失败态，不给退避依据
  const { base: base2, server: server2 } = await start({
    fail: new BrowserError("平台 mock 没有打开的 tab"),
  });
  try {
    const res = await fetch(`${base2}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("x-should-retry"), "false", "强制不重试");
    const body = await res.json() as any;
    assert.equal(body.error.code, "BROWSER");
    assert.match(body.error.message, /没有打开的 tab/, "中文原消息保留");
    assert.ok(!/server.?error|rate.?limit|too many requests|overloaded|timeout/i.test(body.error.message),
      "message 不带可重试模式词");
  } finally {
    await server2.close();
  }

  // 400：客户端请求侧问题 → 失败态，同样强制停
  const { base: base3, server: server3 } = await start({
    fail: new WebPilotError("PROTOCOL_VIOLATION", "协议跑偏"),
  });
  try {
    const res = await fetch(`${base3}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("x-should-retry"), "false", "强制不重试");
    const body = await res.json() as any;
    assert.equal(body.error.code, "PROTOCOL_VIOLATION");
  } finally {
    await server3.close();
  }
});

test("server: 围栏——非 pi 客户端拒绝，pi 客户端放行", async () => {
  const server = new OpenAiServer({
    backend: {
      models: () => ["mock"],
      ask: async () => ({ answer: "好的", cid: "c1", url: "http://mock/chat/c1" }),
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    // 不带 UA → 403
    const denied = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(denied.status, 403);
    // curl 风格 UA → 403
    const curl = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "curl/8.0" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(curl.status, 403);
    // pi UA → 放行
    const ok = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "pi/1.0.0 (linux; node/22; x64) pi-ai" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "x" }] }),
    });
    assert.equal(ok.status, 200);
    // health 不受围栏限制
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
  } finally {
    await server.close();
  }
});

test("server: 围栏——带历史却没绑定已注册会话 → 拒绝", async () => {
  const server = new OpenAiServer({
    backend: {
      models: () => ["mock"],
      ask: async () => ({ answer: "好的", cid: "c1", url: "http://mock/chat/c1" }),
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    // 3 条 user + 无 id → 拒绝
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", "user-agent": "pi" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: "第一句" },
          { role: "assistant", content: "回" },
          { role: "user", content: "第二句" },
          { role: "assistant", content: "回" },
          { role: "user", content: "第三句" },
        ],
      }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as any;
    assert.match(body.error.message, /别处会话搬不过来/);
  } finally {
    await server.close();
  }
});

test("server: 围栏——带历史且绑定已注册会话 → 放行", async () => {
  const server = new OpenAiServer({
    backend: {
      models: () => ["mock"],
      ask: async () => ({ answer: "好的", cid: "c1", url: "http://mock/chat/c1" }),
      hasSession: async () => true,
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "pi", "x-session-id": "sid-ok" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: "第一句" },
          { role: "assistant", content: "回" },
          { role: "user", content: "第二句" },
          { role: "assistant", content: "回" },
          { role: "user", content: "第三句" },
        ],
      }),
    });
    assert.equal(res.status, 200);
  } finally {
    await server.close();
  }
});

test("server: 设了 WEBPILOT_CAPTURE_DIR 就把原始请求抓下来，目录只留最近 20 份", async () => {
  const { mkdtemp, readdir, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "webpilot-capture-"));
  process.env.WEBPILOT_CAPTURE_DIR = dir;
  const { base, server } = await start({ answer: "好" });
  try {
    for (let i = 0; i < 22; i += 1) {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-session-id": "sid-cap" },
        body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: `第 ${i} 句` }] }),
      });
      assert.equal(res.status, 200);
    }
    const files = (await readdir(dir)).filter((name) => name.startsWith("req-")).sort();
    assert.equal(files.length, 20, "只留最近 20 份");
    const last = JSON.parse(await readFile(join(dir, files.at(-1)!), "utf8")) as {
      body: { messages: Array<{ content: string }> };
      headers: Record<string, string>;
    };
    assert.equal(last.body.messages[0]!.content, "第 21 句", "抓的是原始请求体");
    assert.equal(last.headers["x-session-id"], "sid-cap", "头也抓下来");
  } finally {
    delete process.env.WEBPILOT_CAPTURE_DIR;
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("server: 流中途报错 → 吐 error 事件 + 带错误码的 finish_reason", async () => {
  const { base, server } = await start({ fail: new BrowserError("页面没了"), setupTurns: 3 });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", stream: true, messages: [{ role: "user", content: "问一句" }] }),
    });
    const text = await res.text();
    assert.ok(text.includes('"error"'), "有 error 事件");
    assert.ok(text.includes("页面没了"), "错误原因在里面");
    assert.ok(/webpilot_[A-Z_]+/.test(text), "finish_reason 带自己的错误码");
    assert.ok(text.includes("[DONE]"), "流正常收尾");
    assert.ok(!/retry|重试/i.test(text), "不给任何可重试的字样");
  } finally {
    await server.close();
  }
});

test("server: 流式回答是工具调用时，content 里不许再重复那条命令", async () => {
  const { base, server } = await start({ answer: "我看一眼。\n\n```bash\nls -la\n```", setupTurns: 3 });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", stream: true, tools, messages: [{ role: "user", content: "看下目录" }] }),
    });
    const text = await res.text();
    const chunks = text.split("\n\n").filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"));
    let content = "";
    let calls = 0;
    for (const chunk of chunks) {
      const payload = JSON.parse(chunk.slice(6)) as { choices?: Array<{ delta?: { content?: string; tool_calls?: unknown[] } }> };
      const delta = payload.choices?.[0]?.delta;
      if (delta?.content) content += delta.content;
      if (delta?.tool_calls) calls += delta.tool_calls.length;
    }
    assert.equal(content, "我看一眼。", `content 只该有正文：${JSON.stringify(content)}`);
    assert.ok(!content.includes("ls -la"), "命令不许出现在 content 里");
    assert.ok(calls > 0, "工具调用照样发");
  } finally {
    await server.close();
  }
});

test("server: 真流式下 content 只有正文，代码块走 tool_calls（不重复）", async () => {
  const { base, server } = await start({ answer: "我看一眼。\n\n```bash\nls -la\n```", setupTurns: 3, streaming: true });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", stream: true, tools, messages: [{ role: "user", content: "看下目录" }] }),
    });
    const text = await res.text();
    let content = "";
    let calls = 0;
    for (const chunk of text.split("\n\n").filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))) {
      const payload = JSON.parse(chunk.slice(6)) as { choices?: Array<{ delta?: { content?: string; tool_calls?: unknown[] } }> };
      const delta = payload.choices?.[0]?.delta;
      if (delta?.content) content += delta.content;
      if (delta?.tool_calls) calls += delta.tool_calls.length;
    }
    assert.equal(content, "我看一眼。", `流式 content 只该有正文：${JSON.stringify(content)}`);
    assert.ok(!content.includes("ls -la"), "命令不许出现在流式 content 里");
    assert.ok(calls > 0, "工具调用照样发");
  } finally {
    await server.close();
  }
});

test("客户端中途断开（pi 暂停/中断）：后端那轮还会跑完，服务端不许崩", async () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const asked: string[] = [];
  let deltas = 0;
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      setupState: async () => ({ identity: true, tools: true, turns: 5 }),
      ask: async (_platform, _text, _stage, _sessionId, askOpts) => {
        asked.push("ask");
        await sleep(150);
        askOpts?.onDelta?.("", "半截");
        deltas += 1;
        await sleep(150);
        askOpts?.onDelta?.("", "半截半截");
        deltas += 1;
        await sleep(150);
        return { answer: "完整回答", cid: "c1", url: "http://mock/chat/c1" };
      },
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", stream: true, messages: [{ role: "user", content: "你好" }] }),
    });
    const reader = res.body!.getReader();
    await reader.read();       // 先读到第一个 chunk（流已经开始）
    await reader.cancel();     // 客户端中断（= pi 里按 Esc 暂停）
    await sleep(700);          // 后端那轮跑完的时间
    assert.equal(asked.length, 1, "站点已经收到消息了，那一轮停不下来，照样跑完");
    assert.ok(deltas >= 1, "断连之后后端还在往一个已经关掉的流里写");
    const again = await fetch(`${base}/v1/models`);
    assert.equal(again.status, 200, "服务端不许被断连搞崩");
  } finally {
    await server.close();
  }
});


test("server: 压缩请求直接回空（不动网页、不动会话）——非流式", async () => {
  const { base, server, prompts } = await start({ setupTurns: 3 });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].message.content, "");
    assert.equal(body.choices[0].finish_reason, "stop");
    assert.equal(body.choices[0].message.tool_calls, undefined);
    assert.equal(body.usage.total_tokens, 0);
    assert.equal(prompts.length, 0, "压缩请求不许发到网页");
  } finally {
    await server.close();
  }
});

test("server: 压缩请求直接回空——流式也回空 + [DONE]", async () => {
  const { base, server, prompts } = await start({ setupTurns: 3 });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: (() => {
        const parsed = JSON.parse(compactionBody());
        return JSON.stringify({ ...parsed, stream: true });
      })(),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"role":"assistant","content":""/);
    assert.match(text, /"finish_reason":"stop"/);
    assert.match(text, /\[DONE\]/);
    assert.equal(prompts.length, 0, "压缩请求不许发到网页");
  } finally {
    await server.close();
  }
});
