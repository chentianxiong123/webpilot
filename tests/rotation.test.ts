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
