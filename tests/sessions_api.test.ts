import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiServer } from "../src/server.ts";

/** 会话池运维接口：看账（/v1/sessions）。token 账是纯理论累计，没有页面基线对齐。 */
async function start() {
  const entries = [
    { platform: "mock", context_tokens: 3720, turns: 7, setup: { identity: true, tools: true } },
  ];
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      ask: async (_platform, text) => ({ answer: `answer:${text}` }),
      sessionStatus: async () => entries,
    },
    token: "t0k",
    port: 0,
  });
  const base = await server.listen();
  return { base, server, entries };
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
  } finally {
    await server.close();
  }
});
