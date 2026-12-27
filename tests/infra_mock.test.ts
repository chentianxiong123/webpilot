import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KeyedMutex } from "../src/locks.ts";
import { PlatformRateLimiter } from "../src/rate_limits.ts";
import { ProfileManager } from "../src/profiles.ts";
import { RateLimitError, WebPilotError } from "../src/errors.ts";
import { SessionPool } from "../src/sessions.ts";
import { runWithHeal, sendWithFileFallback } from "../src/targets.ts";
import { FileMutex } from "../src/file_lock.ts";

async function tmp(): Promise<string> {
  return await mkdtemp(join(tmpdir(), "webpilot-infra-"));
}

test("KeyedMutex: 同 key 串行，不同 key 并行", async () => {
  const mutex = new KeyedMutex();
  const order: string[] = [];
  let active = 0;
  let peak = 0;
  const job = (key: string, id: string) => mutex.run(key, async () => {
    active += 1;
    peak = Math.max(peak, active);
    order.push(`start:${id}`);
    await new Promise((r) => setTimeout(r, 20));
    order.push(`end:${id}`);
    active -= 1;
  });
  await Promise.all([job("a", "a1"), job("a", "a2"), job("b", "b1")]);
  assert.equal(peak, 2);
  assert.ok(order.indexOf("start:a2") > order.indexOf("end:a1"));
});

test("KeyedMutex: 任务抛错后释放锁", async () => {
  const mutex = new KeyedMutex();
  await assert.rejects(() => mutex.run("k", async () => { throw new Error("boom"); }));
  assert.equal(await mutex.run("k", async () => "ok"), "ok");
});

test("RateLimiter: 每日上限、跨天重置、持久化（没有冷却这回事）", async () => {
  const dir = await tmp();
  try {
    let now = 1_000_000;
    const limiter = new PlatformRateLimiter(dir, () => now);
    await limiter.assertAvailable("p", { max_rounds_per_day: 2 });
    await limiter.recordSuccess("p");
    await limiter.assertAvailable("p", { max_rounds_per_day: 2 });
    await limiter.recordSuccess("p");
    await assert.rejects(() => limiter.assertAvailable("p", { max_rounds_per_day: 2 }), RateLimitError);
    // 换个进程读同一个文件：账还在
    const limiter2 = new PlatformRateLimiter(dir, () => now);
    await assert.rejects(() => limiter2.assertAvailable("p", { max_rounds_per_day: 2 }), /上限/);
    // 跨天归零
    now += 86_400_000;
    await limiter2.assertAvailable("p", { max_rounds_per_day: 2 });
    // 失败不写任何东西：不冷却、不涨轮次
    await limiter2.recordSuccess("p");
    const status = await limiter2.status();
    assert.deepEqual(status, { daily: { p: 1 } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("提问前随机间隔：0 = 不等；设了就在两次提问之间等一段", async () => {
  const dir = await tmp();
  try {
    const limiter = new PlatformRateLimiter(dir);
    assert.equal(await limiter.waitAskInterval("p"), 0, "默认不等");
    assert.equal(await limiter.waitAskInterval("p", { ask_interval_min_ms: 0, ask_interval_max_ms: 0 }), 0);
    assert.equal(await limiter.waitAskInterval("p", { ask_interval_min_ms: 80, ask_interval_max_ms: 80 }), 0, "第一次没有上一次");
    const t0 = Date.now();
    const second = await limiter.waitAskInterval("p", { ask_interval_min_ms: 80, ask_interval_max_ms: 80 });
    assert.ok(Date.now() - t0 >= 60, `要等够：${second}`);
    // 不同平台各自算
    const t1 = Date.now();
    assert.equal(await limiter.waitAskInterval("q", { ask_interval_min_ms: 80, ask_interval_max_ms: 80 }), 0);
    assert.ok(Date.now() - t1 < 60, "别的平台不该被拖");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ProfileManager: 创建/列出/检查/大小；拒绝删除", async () => {
  const dir = await tmp();
  try {
    const manager = new ProfileManager(dir);
    await manager.create("alice");
    await manager.create("bob");
    const list = await manager.list();
    assert.deepEqual(list.map((p) => p.name), ["alice", "bob"]);
    const info = await manager.inspect("alice");
    assert.equal(info.is_dir, true);
    assert.ok(info.size_bytes >= 0);
    await assert.rejects(() => manager.create("../escape"), /非法 profile/);
    await assert.rejects(() => manager.inspect("missing"), /不存在/);
    await assert.rejects(() => manager.remove("alice"), /拒绝删除/);
    assert.deepEqual((await readdir(dir)).sort(), ["alice", "bob"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("RateLimiter: 不同平台并发记录不丢更新", async () => {
  const dir = await tmp();
  try {
    const limiter = new PlatformRateLimiter(dir, () => 1_000_000);
    await Promise.all([
      limiter.recordSuccess("a"),
      limiter.recordSuccess("b"),
      limiter.recordSuccess("c"),
      limiter.recordSuccess("d"),
    ]);
    const status = await limiter.status();
    assert.deepEqual(status.daily, { a: 1, b: 1, c: 1, d: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("跨进程状态锁：两个 limiter 实例并发写 limits.json 不丢更新", async () => {
  const dir = await tmp();
  try {
    const a = new PlatformRateLimiter(dir, () => 1_000_000);
    const b = new PlatformRateLimiter(dir, () => 1_000_000);
    await Promise.all([
      ...Array.from({ length: 10 }, () => a.recordSuccess("p")),
      ...Array.from({ length: 10 }, () => b.recordSuccess("p")),
    ]);
    const status = await a.status();
    assert.equal(status.daily.p, 20);
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes(".tmp") || f.endsWith(".lock")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("跨进程状态锁：并发写 session 文件不损坏 JSON", async () => {
  const dir = await tmp();
  try {
    const a = new SessionPool(dir);
    const b = new SessionPool(dir);
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a : b).recordTurn("mock", {
      cid: `c${i}`, url: `u${i}`, sent: "问", answer: "答",
    })));
    const loaded = await a.get("mock");
    assert.ok(loaded && /^c\d+$/.test(loaded.cid));
    assert.equal(loaded.turns, 20);
    assert.equal(loaded.calls, 20);
    assert.equal(loaded.log.length, 20);
    assert.deepEqual((await readdir(join(dir))).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock")), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("FileMutex: 未释放期间超时报错；残留的旧锁会被清理并抢到", async () => {
  const dir = await tmp();
  try {
    const { utimes, writeFile } = await import("node:fs/promises");
    const lock = join(dir, "x.lock");
    await writeFile(lock, "999999 0\n", "utf8");
    let ran = false;
    const noStale = new FileMutex(lock, { timeoutMs: 200, staleMs: 10_000, retryMs: 10 });
    await assert.rejects(() => noStale.run(async () => { ran = true; }), /超时/);
    assert.equal(ran, false);
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    const stale = new FileMutex(lock, { timeoutMs: 500, staleMs: 50, retryMs: 10 });
    await stale.run(async () => { ran = true; });
    assert.equal(ran, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("整轮自愈：只对页面僵死类重试 1 次，不循环、配置错不重试", async () => {
  let calls = 0;
  // TIMEOUT → 第二次成功
  assert.equal(await runWithHeal("p", async () => {
    calls += 1;
    if (calls === 1) throw new WebPilotError("TIMEOUT", "僵死");
    return "ok";
  }), "ok");
  assert.equal(calls, 2);

  // 配置错 / 验证码 / 登录失效一律不重试
  for (const code of ["SELECTOR_MISS", "CAPTCHA", "NOT_LOGGED_IN", "PROTOCOL_VIOLATION"]) {
    calls = 0;
    await assert.rejects(() => runWithHeal("p", async () => {
      calls += 1;
      throw new WebPilotError(code, code);
    }), new RegExp(code));
    assert.equal(calls, 1, `${code} 不该重试`);
  }

  // 一直失败：也只试 2 次，不循环
  calls = 0;
  await assert.rejects(() => runWithHeal("p", async () => {
    calls += 1;
    throw new WebPilotError("SEND_FAILED", "发不出去");
  }), /发不出去/);
  assert.equal(calls, 2);

  // 站点没开始生成也算可自愈
  calls = 0;
  assert.equal(await runWithHeal("p", async () => {
    calls += 1;
    if (calls === 1) throw new WebPilotError("NO_ANSWER_STARTED", "空气泡");
    return 1;
  }), 1);
  assert.equal(calls, 2);
});

test("整轮自愈：已经往客户端吐过流就不再重试（否则会吐重复内容）", async () => {
  let calls = 0;
  await assert.rejects(() => runWithHeal("p", async () => {
    calls += 1;
    throw new WebPilotError("TIMEOUT", "吐了一半就卡住");
  }, () => false), /吐了一半/);
  assert.equal(calls, 1, "吐过流就不许重来");
});

test("附件优先、失败回退文本：sendWithFileFallback", async () => {
  let cleaned = 0;
  // 上传成功 → 发原文本（一句话）
  assert.equal(
    await sendWithFileFallback(async () => undefined, async () => { cleaned += 1; }, "一句话", "整段", "p"),
    "一句话",
  );
  assert.equal(cleaned, 0, "成功不该清附件");
  // 上传失败 + 有回退文本 → 清掉半截附件，改发整段文本
  assert.equal(
    await sendWithFileFallback(
      async () => { throw new WebPilotError("UPLOAD_FAILED", "口没配"); },
      async () => { cleaned += 1; },
      "一句话",
      "整段文本",
      "p",
    ),
    "整段文本",
  );
  assert.equal(cleaned, 1, "失败要清掉可能残留的附件");
  // 上传失败 + 没回退文本 → 原样抛出（不许静默丢附件）
  await assert.rejects(
    () => sendWithFileFallback(
      async () => { throw new WebPilotError("UPLOAD_FAILED", "口没配"); },
      async () => undefined,
      "一句话",
      undefined,
      "p",
    ),
    /口没配/,
  );
});
