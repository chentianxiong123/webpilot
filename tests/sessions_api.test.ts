import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiServer } from "../src/server.ts";

/**
 * 会话池的两个运维接口：看账（/v1/sessions）和基线对齐（/v1/sessions/rebase）。
 * 基线对齐的口径：
 *   - 默认 max：自己逐轮累计 vs 页面现量，取较大者（站点会裁剪气泡，页面量出来是下限）
 *   - page：按页面现量
 *   - turns：保持自己累计不动
 *   - set：人工给定值
 */
async function start() {
  const calls: Array<{ platform: string; mode?: string | undefined; tokens?: number | undefined }> = [];
  const entries = [
    { platform: "mock", context_tokens: 3720, page_tokens: 1739, turns: 7, seeded: true, setup: { identity: true, tools: true } },
  ];
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      ask: async (_platform, text) => ({ answer: `answer:${text}` }),
      sessionStatus: async () => entries,
      rebaseSession: async (platform, mode, tokens) => {
        calls.push({ platform, mode, tokens });
        return { platform, before: 3720, after: 3720, page: 1739, turns: 7 };
      },
    },
    token: "t0k",
    port: 0,
  });
  const base = await server.listen();
  return { base, server, calls, entries };
}

test("GET /v1/sessions 返回会话池快照（要鉴权）", async () => {
  const { base, server } = await start();
  try {
    const denied = await fetch(`${base}/v1/sessions`);
    assert.equal(denied.status, 401);

    const ok = await fetch(`${base}/v1/sessions`, { headers: { authorization: "Bearer t0k" } });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { object: string; data: Array<Record<string, unknown>> };
    assert.equal(body.object, "list");
    assert.equal(body.data[0]!.context_tokens, 3720);
    assert.equal(body.data[0]!.page_tokens, 1739, "页面现量是下限，单独留痕");
  } finally {
    await server.close();
  }
});

test("POST /v1/sessions/rebase 支持 max/page/turns/set 四种口径", async () => {
  const { base, server, calls } = await start();
  const headers = { authorization: "Bearer t0k", "content-type": "application/json" };
  try {
    const cases: Array<[Record<string, unknown>, string | undefined, number | undefined]> = [
      [{}, undefined, undefined],
      [{ mode: "page" }, "page", undefined],
      [{ mode: "turns" }, "turns", undefined],
      [{ mode: "set", tokens: 3720 }, "set", 3720],
      [{ model: "mock", mode: "set", tokens: 1 }, "set", 1],
    ];
    for (const [body, mode, tokens] of cases) {
      const res = await fetch(`${base}/v1/sessions/rebase`, { method: "POST", headers, body: JSON.stringify(body) });
      assert.equal(res.status, 200, JSON.stringify(body));
      const payload = (await res.json()) as { object: string; data: unknown[] };
      assert.equal(payload.object, "list");
      assert.equal(payload.data.length, 1);
      const last = calls.at(-1)!;
      assert.equal(last.platform, "mock");
      assert.equal(last.mode, mode);
      assert.equal(last.tokens, tokens);
    }
  } finally {
    await server.close();
  }
});

test("POST /v1/sessions/rebase 不带鉴权直接拒绝", async () => {
  const { base, server, calls } = await start();
  try {
    const res = await fetch(`${base}/v1/sessions/rebase`, { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    assert.equal(calls.length, 0, "没鉴权就不能动账本");
  } finally {
    await server.close();
  }
});
