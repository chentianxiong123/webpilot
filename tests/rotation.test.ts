import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionPool } from "../src/sessions.ts";

test("rotation: 标记落盘，换进程也还在；清掉就没了", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-rotation-"));
  try {
    const pool = new SessionPool(dir);
    assert.equal(await pool.hasRotation("newapi/agnes"), false, "一开始没有标记");
    await pool.markRotation("newapi/agnes");
    assert.equal(await pool.hasRotation("newapi/agnes"), true);
    // 另一个实例读同一个目录：标记必须还在（serve 重启不能丢）
    const restarted = new SessionPool(dir);
    assert.equal(await restarted.hasRotation("newapi/agnes"), true);
    await restarted.clearRotation("newapi/agnes");
    assert.equal(await pool.hasRotation("newapi/agnes"), false, "清掉之后两边都读不到");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rotation: 标记按平台分开，不串台", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-rotation-"));
  try {
    const pool = new SessionPool(dir);
    await pool.markRotation("newapi/agnes");
    assert.equal(await pool.hasRotation("newapi/agnes"), true);
    assert.equal(await pool.hasRotation("other/platform"), false);
    await pool.clearRotation("other/platform"); // 清一个不存在的：不许炸
    assert.equal(await pool.hasRotation("newapi/agnes"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rotation: 旧账本没有 pending_rotation 字段也能读", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-rotation-"));
  try {
    const pool = new SessionPool(dir);
    await pool.begin("newapi/agnes", { platform: "newapi/agnes" });
    assert.equal(await pool.hasRotation("newapi/agnes"), false);
    // 有标记的时候，会话账本身不受影响
    await pool.markRotation("newapi/agnes");
    assert.ok(await pool.get("newapi/agnes"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rotation: 标记挂在 session id 上——别的 id 不算，同一个 id 才算", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-rotation-"));
  try {
    const pool = new SessionPool(dir);
    await pool.markRotation("newapi/agnes", "sid-A");
    assert.equal(await pool.hasRotation("newapi/agnes", "sid-A"), true, "同一个 id 才换会话");
    assert.equal(await pool.hasRotation("newapi/agnes", "sid-B"), false, "换了 id 不许清别人的会话");
    assert.equal(await pool.hasRotation("newapi/agnes"), false, "没带 id 的请求也不匹配");
    // 客户端全程不带 id：平台键上记空串，不带 id 的请求照样能匹配
    await pool.markRotation("newapi/agnes", "");
    assert.equal(await pool.hasRotation("newapi/agnes", ""), true);
    assert.equal(await pool.hasRotation("newapi/agnes", "sid-A"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rotation: 摘要指纹落盘、换进程还在；清平台时跟着作废", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-handover-"));
  try {
    const pool = new SessionPool(dir);
    assert.equal(await pool.getHandoverHash("newapi/agnes#sid-a"), "", "一开始没有指纹");
    await pool.setHandoverHash("newapi/agnes#sid-a", "abc123");
    assert.equal(await pool.getHandoverHash("newapi/agnes#sid-a"), "abc123");
    // serve 重启：指纹必须还在（不然每轮都会重建开场）
    const restarted = new SessionPool(dir);
    assert.equal(await restarted.getHandoverHash("newapi/agnes#sid-a"), "abc123");
    // 换会话会 clearPlatform，指纹跟着作废（所以必须 rotate 之后再写）
    await restarted.clearPlatform("newapi/agnes");
    assert.equal(await pool.getHandoverHash("newapi/agnes#sid-a"), "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rotation: 后端没接摘要指纹时要叫一声（不然每轮都清页面）", async () => {
  const { OpenAiServer } = await import("../src/server.ts");
  const { setLogger } = await import("../src/log.ts");
  const lines: string[] = [];
  setLogger((line) => lines.push(line));
  const server = new OpenAiServer({
    allowOnlyPi: false,
    backend: {
      models: () => ["mock"],
      setupState: async () => ({ identity: true, tools: true, turns: 3 }),
      ask: async () => ({ answer: "好", cid: "c1", url: "http://mock/chat/c1" }),
      rotate: async () => {},
      // 故意不接 handoverHash / markHandover
    },
    port: 0,
  });
  const base = await server.listen();
  try {
    const marker = "The conversation history before this point was compacted into the following summary:";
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
    assert.ok(lines.some((line) => line.includes("后端没接摘要指纹")), `日志里要有警告：${lines.join(" / ")}`);
  } finally {
    await server.close();
    setLogger(() => {});
  }
});

test("rotation: serve 的后端适配层把换会话/摘要指纹都接上了（漏接就每轮清页面）", async () => {
  const { supervisorBackend } = await import("../src/cli.ts");
  const calls: string[] = [];
  const fake = {
    chat: async () => ({ answer: "x", cid: "", url: "" }),
    setupState: async () => ({ identity: false, tools: false, turns: 0 }),
    rankSessions: async () => [],
    markRotation: async () => { calls.push("markRotation"); },
    hasRotation: async () => false,
    rotate: async () => { calls.push("rotate"); },
    handoverHash: async () => "h1",
    markHandover: async (_m: string, _s: string | undefined, h: string) => { calls.push(`markHandover:${h}`); },
    sessionStatus: async () => [],
    rebaseSession: async () => ({}),
  } as unknown as Parameters<typeof supervisorBackend>[0];
  const backend = supervisorBackend(fake, [{ key: "mock" } as never]);
  for (const name of [
    "models", "ask", "setupState", "rankSessions", "markRotation", "hasRotation",
    "rotate", "handoverHash", "markHandover", "sessionStatus", "rebaseSession",
  ] as const) {
    assert.equal(typeof backend[name], "function", `后端适配层漏接了 ${name}`);
  }
  assert.equal(await backend.handoverHash!("mock", "sid"), "h1");
  await backend.markHandover!("mock", "sid", "h2");
  assert.deepEqual(calls, ["markHandover:h2"]);
});
