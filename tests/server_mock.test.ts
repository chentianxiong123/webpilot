import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiServer } from "../src/server.ts";
import { RateLimitError } from "../src/errors.ts";
import type { ChatAgentResult } from "../src/chat_agent.ts";

function result(answer: string): ChatAgentResult {
  return { answer, cid: "c1", url: "http://mock/chat/c1", tool_results: [], rounds: 0 };
}

async function start(opts: { token?: string; rateLimit?: boolean; answer?: string } = {}) {
  const prompts: Array<{ platform: string; text: string }> = [];
  const server = new OpenAiServer({
    backend: {
      models: () => ["mock", "mock2"],
      prompt: async (platform, text) => {
        prompts.push({ platform, text });
        if (opts.rateLimit) throw new RateLimitError("cooling");
        return result(opts.answer ?? `answer:${text}`);
      },
    },
    ...(opts.token ? { token: opts.token } : {}),
    port: 0,
  });
  const base = await server.listen();
  return { base, server, prompts };
}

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

test("server: 非流式 chat completions", async () => {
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
    assert.equal(body.choices[0].message.content, "最终回答");
    assert.deepEqual(prompts, [{ platform: "mock", text: "你好" }]);
  } finally {
    await server.close();
  }
});

test("server: SSE 流式 + include_usage + [DONE]", async () => {
  const { base, server } = await start({ answer: "流式回答" });
  try {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "mock",
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /chat\.completion\.chunk/);
    assert.match(text, /流式回答/);
    assert.match(text, /"usage":\{/);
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
