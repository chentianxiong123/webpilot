import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { KeyedMutex } from "../src/locks.ts";
import { PlatformRateLimiter } from "../src/rate_limits.ts";
import { ProfileManager } from "../src/profiles.ts";
import { RateLimitError } from "../src/errors.ts";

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

test("RateLimiter: 每日上限、冷却、成功后清冷却、持久化", async () => {
  const dir = await tmp();
  try {
    let now = 1_000_000;
    const limiter = new PlatformRateLimiter(dir, () => now);
    await limiter.assertAvailable("p", { max_rounds_per_day: 2, platform_cooldown_s: 10 });
    await limiter.recordSuccess("p");
    await limiter.assertAvailable("p", { max_rounds_per_day: 2, platform_cooldown_s: 10 });
    await limiter.recordSuccess("p");
    await assert.rejects(() => limiter.assertAvailable("p", { max_rounds_per_day: 2, platform_cooldown_s: 10 }), RateLimitError);
    const dir2 = dir;
    const limiter2 = new PlatformRateLimiter(dir2, () => now);
    await assert.rejects(() => limiter2.assertAvailable("p", { max_rounds_per_day: 2, platform_cooldown_s: 10 }), /上限/);
    now += 86_400_000;
    await limiter2.assertAvailable("p", { max_rounds_per_day: 2, platform_cooldown_s: 10 });
    await limiter2.recordFailure("p", { platform_cooldown_s: 10 });
    await assert.rejects(() => limiter2.assertAvailable("p", { platform_cooldown_s: 10 }), /冷却中/);
    const status = await limiter2.status();
    assert.equal(status.cooldown_s.p, 10);
    now += 11_000;
    await limiter2.assertAvailable("p", { platform_cooldown_s: 10 });
    await limiter2.recordSuccess("p");
    assert.equal((await limiter2.status()).cooldown_s.p, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("RateLimiter: 冷却 0 表示关闭，失败不写冷却", async () => {
  const dir = await tmp();
  try {
    const limiter = new PlatformRateLimiter(dir, () => 1000);
    await limiter.recordFailure("p", { platform_cooldown_s: 0 });
    assert.deepEqual(await limiter.status(), { daily: {}, cooldown_s: {} });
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
