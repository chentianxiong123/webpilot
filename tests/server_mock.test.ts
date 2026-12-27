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
    /** 压缩请求的指纹命中排行（假后端直接给定） */
    ranked?: Array<{ sessionId: string; hits: number }>;
    setupTurns?: number;
    /** 给假后端接上换会话那一套（markRotation/hasRotation/rotate） */
    rotation?: boolean;
    /** 给假后端接上摘要指纹（handoverHash/markHandover） */
    handover?: boolean;
    /** 让假后端把回答当增量吐一次（模拟真流式） */
    streaming?: boolean;
    /** 让假 rotate 抛错（模拟换会话时网页失败） */
    failRotation?: Error;
  } = {},
) {
  const prompts: Array<{ platform: string; text: string }> = [];
  const calls: Array<{ text: string; opts?: { probes?: string[]; compaction?: boolean } }> = [];
  let turns = opts.setupTurns ?? 0;
  let rotationPending: string | null = null;
  let handoverDone = "";
  const rotations: Array<{ platform: string; sessionId?: string }> = [];
  const queue = [...(opts.answers ?? [])];
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock", "mock2"],
      rankSessions: async () => opts.ranked ?? [],
      setupState: async () => ({ identity: turns >= 1, tools: turns >= 2, turns }),
      ask: async (platform, text, _stage, _sessionId, askOpts) => {
        prompts.push({ platform, text });
        calls.push({ text, ...(askOpts ? { opts: askOpts } : {}) });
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
  const backend = (server as unknown as { opts: { backend: Record<string, unknown> } }).opts.backend;
  if (opts.rotation) {
    backend.markRotation = async (_platform: string, sessionId?: string) => { rotationPending = sessionId ?? ""; };
    backend.hasRotation = async (_platform: string, sessionId?: string) => rotationPending !== null && rotationPending === (sessionId ?? "");
    backend.rotate = async (platform: string, sessionId?: string) => {
      if (opts.failRotation) throw opts.failRotation;
      rotations.push({ platform, ...(sessionId ? { sessionId } : {}) });
      rotationPending = null;
      turns = 0;
    };
  }
  if (opts.handover) {
    backend.handoverHash = async () => handoverDone;
    backend.markHandover = async (_platform: string, _sessionId: string | undefined, hash: string) => {
      handoverDone = hash;
    };
  }
  const base = await server.listen();
  return {
    base, server, prompts, calls, rotations, backend,
    isRotationPending: () => rotationPending,
    setTurns: (n: number) => { turns = n; },
    setRotate: (fn: (platform: string, sessionId?: string) => Promise<void>) => { backend.rotate = fn; },
    resetRotate: () => { backend.rotate = async (platform: string, sessionId?: string) => {
      rotations.push({ platform, ...(sessionId ? { sessionId } : {}) });
      rotationPending = null;
      turns = 0;
    }; },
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
    assert.match(prompts[0]!.text, /^执行命令\n\n你是一个乐于助人的软件工程助手/);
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

test("server: 压缩请求没带 x-session-id → 按指纹找回会话，发给网页写摘要", async () => {
  const { base, server, prompts, calls } = await start({
    answer: "这是摘要",
    ranked: [{ sessionId: "sid-A", hits: 5 }, { sessionId: "sid-B", hits: 1 }],
    setupTurns: 3,
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].message.content, "这是摘要");
    assert.equal(prompts.length, 1, "压缩只发一次，不重发、不补设定");
    assert.match(prompts[0]!.text, /阅读全文/);
    assert.equal(calls[0]!.opts?.compaction, true, "标成压缩轮：不计轮数");
    assert.ok((calls[0]!.opts?.probes ?? []).length > 0, "指纹要带给后端记账");
  } finally {
    await server.close();
  }
});

test("server: turn-prefix 压缩请求发短指令，不跟历史摘要重复", async () => {
  const { base, server, prompts } = await start({
    answer: "这一轮开头：改压缩提示词。",
    ranked: [{ sessionId: "sid-A", hits: 3 }],
    setupTurns: 3,
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody("The messages above are earlier context from an ongoing conversation. Later messages are stored separately."),
    });
    assert.equal(res.status, 200);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]!.text, /前一段/, "turn-prefix 用短指令");
    assert.ok(!prompts[0]!.text.includes("阅读全文"), "别让它把全量摘要再写一遍");
  } finally {
    await server.close();
  }
});

test("server: update 压缩请求走全量交接指令，不算成 turn-prefix", async () => {
  const { base, server, prompts } = await start({
    answer: "这是更新后的摘要",
    ranked: [{ sessionId: "sid-A", hits: 2 }],
    setupTurns: 3,
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(
        "The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.",
      ),
    });
    assert.equal(res.status, 200);
    assert.match(prompts[0]!.text, /阅读全文/, "update 要全量交接指令");
    assert.ok(!prompts[0]!.text.includes("前一段"), "别把它当 turn-prefix");
  } finally {
    await server.close();
  }
});

test("server: 压缩轮打标记；下一轮带 <summary> 才换会话，摘要拼进开场", async () => {
  const { base, server, prompts, rotations, isRotationPending } = await start({
    answer: "好",
    ranked: [{ sessionId: "sid-A", hits: 3 }],
    setupTurns: 3,
    rotation: true,
  });
  try {
    // ① 压缩请求：写摘要 + 打标记，但**不清页面**
    const compacted = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(compacted.status, 200);
    assert.equal(rotations.length, 0, "压缩轮不许换会话（第二个压缩请求还要靠旧页面的指纹）");
    assert.equal(isRotationPending(), "sid-A", "标记要挂在压缩时绑定的 session id 上");

    // ② pi 压缩后第一轮：带 <summary> 的 user 消息
    const marker = "The conversation history before this point was compacted into the following summary:";
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      // 压缩后依旧是以前那个 session id：这就是它该换会话的依据
      headers: { "content-type": "application/json", "x-session-id": "sid-A" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [
          { role: "user", content: `${marker}\n\n<summary>\n目标：把压缩提示词改成交接摘要\n</summary>` },
          { role: "user", content: "接着改 chatpage 的换会话" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(rotations.length, 1, "换会话只做一次");
    // 0→1 发「摘要 + 用户的话 + 身份 + 工具说明」合并一轮
    const first = prompts.map((item) => item.text).find((text) => text.includes("乐于助人的软件工程助手"))!;
    assert.match(first, /接着上面这段继续做/);
    assert.match(first, /把压缩提示词改成交接摘要/, "摘要要带进去");
    assert.match(first, /接着改 chatpage 的换会话/, "用户的话要带进去");
    assert.match(first, /乐于助人的软件工程助手/, "账本归零 → 重新发身份");
    assert.match(first, /好的，给你工具：bash/, "账本归零 → 重新发工具说明");
    assert.equal(isRotationPending(), null, "标记用掉就清");
  } finally {
    await server.close();
  }
});

test("server: 带 <summary> 的请求总是换会话，摘要拼开场", async () => {
  const { base, server, prompts, rotations } = await start({ answer: "好", setupTurns: 3, rotation: true });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>\n旧摘要\n</summary>` },
          { role: "user", content: "接着做下一件事" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(rotations.length, 1, "带 summary 就换会话");
    assert.ok(prompts.at(-1)!.text.includes("接着上面这段继续做"), "摘要拼开场");
    assert.ok(prompts.at(-1)!.text.includes("旧摘要"), "摘要内容拼进开场");
    assert.ok(!prompts.at(-1)!.text.includes("compacted into the following summary"), "summary 标记不发给网页");
  } finally {
    await server.close();
  }
});

test("server: 压缩后开场带对话文本和工具调用命令，不带工具结果", async () => {
  const { base, server, prompts, rotations } = await start({ answer: "好", setupTurns: 3, rotation: true });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [
          { role: "user", content: `${marker}\n\n<summary>\n旧摘要\n</summary>` },
          { role: "user", content: "先看一下目录" },
          {
            role: "assistant",
            content: "我看一眼。",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "bash", arguments: '{"command":"ls -la"}' } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "总用量 12\n一大段源码 dump" },
          { role: "assistant", content: "目录看完了。" },
          { role: "user", content: "现在做下一件事" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(rotations.length, 1, "带 summary 就换会话");
    const text = prompts.at(-1)!.text;
    assert.ok(text.includes("旧摘要"), "摘要拼进开场");
    assert.ok(text.includes("用户：先看一下目录"), "前面的用户话在");
    assert.ok(text.includes("助手：我看一眼。"), "助手的话在");
    assert.ok(text.includes("```bash\nls -la\n```"), "工具调用命令本身还原成代码块（纯 bash）");
    assert.ok(text.includes("助手：目录看完了。"), "后面的助手话在");
    assert.ok(text.includes("用户：现在做下一件事"), "最后一句用户话在");
    assert.ok(!text.includes("总用量 12"), "工具结果不要");
    assert.ok(!text.includes("compacted into the following summary"), "summary 标记不发给网页");
  } finally {
    await server.close();
  }
});

test("server: 压缩后来了另一个 session id → 带 summary 换新会话", async () => {
  const { base, server, rotations, isRotationPending } = await start({
    answer: "好",
    ranked: [{ sessionId: "sid-A", hits: 3 }],
    setupTurns: 3,
    rotation: true,
  });
  try {
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(isRotationPending(), "sid-A");
    const marker = "The conversation history before this point was compacted into the following summary:";
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sid-B" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>\n摘要\n</summary>` },
          { role: "user", content: "我是另一个会话" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(rotations.length, 1, "带 summary 就换新会话（sid-B）");
    assert.equal(isRotationPending(), null, "换会话清了平台标记");
  } finally {
    await server.close();
  }
});

test("server: 压缩请求指纹一条都没命中 → 明确报错，不猜", async () => {
  const { base, server, prompts } = await start({ ranked: [] });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as any;
    assert.match(body.error.message, /绑不上会话/);
    assert.equal(prompts.length, 0, "绑不上就不许往网页里发");
  } finally {
    await server.close();
  }
});

test("server: 压缩请求指纹并列命中 → 明确报错，不猜", async () => {
  const { base, server } = await start({ ranked: [{ sessionId: "sid-A", hits: 4 }, { sessionId: "sid-B", hits: 4 }] });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as any;
    assert.match(body.error.message, /并列命中/);
  } finally {
    await server.close();
  }
});

test("server: 普通请求把指纹带给后端（下次压缩靠它找回会话）", async () => {
  const { base, server, calls } = await start({ answer: "好" });
  try {
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "把 src/targets.ts 里的会话判定改成只看会话池。" }] }),
    });
    assert.ok((calls[0]!.opts?.probes ?? []).length > 0, "正常请求也要带指纹");
    assert.equal(calls[0]!.opts?.compaction, undefined);
  } finally {
    await server.close();
  }
});

test("server: 压缩回答里的代码块不许被当成工具调用", async () => {
  const fence = String.fromCharCode(96, 96, 96);
  const { base, server } = await start({
    answer: `摘要如下：${fence}bash\necho hi\n${fence}`,
    ranked: [{ sessionId: "sid-A", hits: 3 }],
  });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [{ role: "system", content: summarizerSystem }, { role: "user", content: "conversation to summarize" }],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as any;
    assert.equal(body.choices[0].message.tool_calls, undefined, "摘要里的代码块不是工具调用");
    assert.match(body.choices[0].message.content, /摘要如下/);
  } finally {
    await server.close();
  }
});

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

test("server: 换会话失败时——报错、标记留着等下次重试、账本不被清掉", async () => {
  const { base, server, prompts, rotations, isRotationPending, resetRotate } = await start({
    answer: "好",
    ranked: [{ sessionId: "sid-A", hits: 3 }],
    setupTurns: 3,
    rotation: true,
    failRotation: new WebPilotError("TIMEOUT", "模拟换会话时网页超时"),
  });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    // ① 压缩轮先打标记
    const compacted = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(compacted.status, 200);
    assert.equal(isRotationPending(), "sid-A", "压缩轮打标记");

    // ② 压缩后第一轮：换会话失败 → 明确报错（不是静默降级）
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sid-A" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>交接摘要</summary>` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    // 网页侧失败按 500（学老项目错误契约）
    assert.equal(res.status, 500, "换会话失败明确报错，不静默降级");
    const body = await res.json() as any;
    assert.match(body.error.message, /模拟换会话时网页超时/);
    assert.equal(rotations.length, 0, "rotate 没做成");
    assert.equal(prompts.length, 1, "只发过压缩轮那一次，换会话失败不许再发设定");
    // ③ 标记留着：下次请求还会尝试换会话（重试路径）
    assert.equal(isRotationPending(), "sid-A", "失败后标记不许丢");

    // ④ 恢复后同一请求再来一次：换会话成功，摘要拼进开场
    resetRotate();
    const res2 = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sid-A" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>交接摘要</summary>` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    assert.equal(res2.status, 200);
    assert.equal(rotations.length, 1, "重试时换会话成功");
    assert.equal(isRotationPending(), null, "换完标记清掉");
  } finally {
    await server.close();
  }
});

test("server: <summary> 出现在 tool 结果里不触发换会话（只认 user 消息）", async () => {
  const { base, server, prompts, rotations, isRotationPending } = await start({
    answer: "好",
    ranked: [{ sessionId: "sid-A", hits: 3 }],
    setupTurns: 3,
    rotation: true,
  });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    // 压缩轮先打标记（模拟上一轮压缩过）
    const compacted = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: compactionBody(),
    });
    assert.equal(compacted.status, 200);
    assert.equal(isRotationPending(), "sid-A", "压缩轮打标记");

    // 下一轮：摘要文本躺在 **tool 结果** 里（模型把摘要当工具输出回传）
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-session-id": "sid-A" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [
          { role: "user", content: "上一轮的任务" },
          { role: "assistant", content: "```Bash\necho hi\n```" },
          { role: "tool", tool_call_id: "call_1", content: `${marker}\n\n<summary>\n假摘要\n</summary>` },
          { role: "user", content: "继续做" },
        ],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(rotations.length, 0, "tool 结果里的 <summary> 不许触发换会话");
    const last = prompts.map((item) => item.text).at(-1)!;
    assert.ok(!last.includes("接着上面这段继续做"), "也不许把假摘要拼进开场");
    assert.ok(!last.includes("假摘要"), "tool 结果原样回灌，不当交接摘要");
    assert.equal(isRotationPending(), "sid-A", "标记没被用掉，留给真正的下一轮");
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

test("server: 同一份摘要只换一次会话，第二轮按增量发（工具结果能进网页）", async () => {
  const { base, server, prompts, rotations } = await start({
    answersFor: (text) => (text.includes("bash 的结果") ? "好，测试通过" : "```bash\nnpm test\n```"),
    setupTurns: 3,
    rotation: true,
    handover: true,
  });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const tools = [{
      type: "function" as const,
      function: { name: "bash", parameters: { properties: { command: { type: "string" as const } } } },
    }];
    const summary = { role: "user", content: [{ type: "text", text: `${marker}\n\n<summary>\n旧摘要\n</summary>` }] };
    const base0 = [
      summary,
      { role: "user", content: "先看下项目" },
      { role: "assistant", content: "我看一眼", tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "README.md" },
      { role: "user", content: "跑一下测试" },
    ];
    const first = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", tools, messages: base0 }),
    });
    assert.equal(first.status, 200);
    assert.equal(rotations.length, 1, "第一轮换会话");
    assert.ok(prompts.at(-1)!.text.includes("旧摘要"), "摘要在开场里");

    // 第二轮：pi 执行完 bash 回传结果，历史里那条摘要还在（pi 一直会带）
    const second = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        tools,
        messages: [
          ...base0,
          { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "bash", arguments: '{"command":"npm test"}' } }] },
          { role: "tool", tool_call_id: "c2", content: "540 passed" },
        ],
      }),
    });
    assert.equal(second.status, 200);
    assert.equal(rotations.length, 1, "同一份摘要不重复换会话");
    const sent = prompts.at(-1)!.text;
    assert.ok(sent.includes("bash 的结果"), "第二轮发的是工具结果");
    assert.ok(sent.includes("540 passed"), "工具结果内容进网页");
    assert.ok(!sent.includes("接着上面这段继续做"), "不再重发开场");
  } finally {
    await server.close();
  }
});

test("server: 摘要换了（新一次压缩）才再换会话", async () => {
  const { base, server, rotations } = await start({ answer: "好", setupTurns: 3, rotation: true, handover: true });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const send = (text: string) => fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>\n${text}\n</summary>` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    await send("第一次压缩的摘要");
    assert.equal(rotations.length, 1);
    await send("第一次压缩的摘要");
    assert.equal(rotations.length, 1, "同一份摘要不再换");
    await send("第二次压缩的新摘要");
    assert.equal(rotations.length, 2, "摘要换了就换会话");
  } finally {
    await server.close();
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

test("server: 开场发送失败时不记摘要指纹（否则页面空着却被当成发过了）", async () => {
  const { base, server, rotations } = await start({ fail: new BrowserError("页面没了"), setupTurns: 3, rotation: true, handover: true });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>摘要</summary>` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    assert.equal(res.status, 500);
    assert.equal(rotations.length, 1, "换会话做了");
    // 同一个摘要再来一次：因为上次没发成功，必须再换一次（不许当成已经开场过）
    await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [
          { role: "user", content: `${marker}\n\n<summary>摘要</summary>` },
          { role: "user", content: "继续" },
        ],
      }),
    });
    assert.equal(rotations.length, 2, "上次没发成功 → 这次还得重建开场");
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

test("server: 压缩后交接文本优先走附件 handover.md，输入框只发一句话（平台收 .md 时）", async () => {
  const { base, server, calls, backend } = await start({ answer: "好", setupTurns: 3, rotation: true, handover: true });
  // 假后端声明：文档口收 .md
  backend.uploadLimits = () => ({ docAccept: [".md", ".txt"], imageAccept: [], mixedAllowed: false });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const summary = { role: "user", content: [{ type: "text", text: `${marker}\n\n<summary>\n旧摘要</summary>` }] };
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        messages: [summary, { role: "user", content: "先看下项目" }],
      }),
    });
    assert.equal(res.status, 200);
    const last = calls.at(-1)!;
    const files = (last.opts as { files?: Array<{ name: string; buffer: Buffer }> } | undefined)?.files;
    assert.ok(files && files.length === 1, "交接文本走附件");
    assert.equal(files![0]!.name, "handover.md");
    assert.ok(files![0]!.buffer.toString("utf8").includes("旧摘要"), "附件里带摘要");
    assert.ok(files![0]!.buffer.toString("utf8").includes("先看下项目"), "附件里带对话文本");
    assert.match(last.text, /历史在附件 handover\.md 里/, "输入框只发一句话");
    const fallback = (last.opts as { fallbackText?: string } | undefined)?.fallbackText ?? "";
    assert.ok(fallback.includes("接着上面这段继续做"), "回退文本备着");
    assert.ok(fallback.includes("旧摘要"), "回退文本就是原来那整段");
  } finally {
    await server.close();
  }
});

test("server: 平台不收 .md → 交接文本还是整段粘贴（不走附件）", async () => {
  const { base, server, calls, backend } = await start({ answer: "好", setupTurns: 3, rotation: true, handover: true });
  backend.uploadLimits = () => ({ docAccept: [".pdf"], imageAccept: [], mixedAllowed: false });
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
    const summary = { role: "user", content: [{ type: "text", text: `${marker}\n\n<summary>\n旧摘要</summary>` }] };
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [summary, { role: "user", content: "先看下项目" }] }),
    });
    assert.equal(res.status, 200);
    const last = calls.at(-1)!;
    assert.equal((last.opts as { files?: unknown } | undefined)?.files, undefined, "不该带附件");
    assert.ok(last.text.includes("接着上面这段继续做"), "整段文本粘贴");
    assert.ok(last.text.includes("旧摘要"));
  } finally {
    await server.close();
  }
});
