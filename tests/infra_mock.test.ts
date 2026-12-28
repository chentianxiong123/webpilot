import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KeyedMutex } from "../src/locks.ts";
import { ProfileManager } from "../src/profiles.ts";
import { WebPilotError } from "../src/errors.ts";
import { SessionPool } from "../src/sessions.ts";
import { runWithHeal } from "../src/targets.ts";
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

