import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPACTION_PROMPT,
  MIN_FINGERPRINT_HITS,
  compactionKind,
  messageHash,
  pickSession,
  requestFingerprints,
} from "../src/compaction_guard.ts";

const sys = { role: "system", content: "You are a context summarization assistant. Summarize." };

test("compaction: 三种压缩请求都认出来", () => {
  assert.equal(compactionKind([sys, { role: "user", content: "Here is the conversation to summarize:\n\n..." }]), "history");
  assert.equal(
    compactionKind([sys, { role: "user", content: "These are NEW conversation messages to incorporate: ..." }]),
    "prefix",
  );
  assert.equal(
    compactionKind([sys, { role: "user", content: "Here is the earlier context from an ongoing conversation: ..." }]),
    "update",
  );
});

test("compaction: 普通对话不误判", () => {
  assert.equal(compactionKind([{ role: "user", content: "帮我总结这段对话" }]), null);
  assert.equal(compactionKind([{ role: "system", content: "You are a coding assistant." }, { role: "user", content: "你好" }]), null);
  assert.equal(compactionKind([]), null);
  // 有 summarizer 的 system，但最后一条 user 不是摘要指令 → 不是压缩
  assert.equal(compactionKind([sys, { role: "user", content: "只回复两个字：收到" }]), null);
});

test("compaction: content 是 parts 数组时也能认（pi 的图片/文本混排）", () => {
  const kind = compactionKind([
    { role: "system", content: [{ type: "text", text: "You are a context summarization assistant." }] },
    { role: "user", content: [{ type: "text", text: "conversation to summarize" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] },
  ]);
  assert.equal(kind, "history");
});

test("compaction: 指纹跳过 system（那是每个会话都一样的固定提示词）", () => {
  const hashes = requestFingerprints([
    { role: "system", content: "You are a coding assistant." },
    { role: "user", content: "你好" },
    { role: "assistant", content: "收到" },
  ]);
  assert.equal(hashes.length, 2);
  assert.ok(!hashes.includes(messageHash("system", "You are a coding assistant.")));
});

test("compaction: tool 结果只拿前 512 字算（pi 摘要时会截断到 2000 字）", () => {
  const long = "a".repeat(4000);
  assert.equal(messageHash("tool", long), messageHash("tool", long.slice(0, 512)));
  assert.notEqual(messageHash("tool", "b".repeat(4000)), messageHash("tool", long));
  // user 不截断
  assert.notEqual(messageHash("user", long), messageHash("user", long.slice(0, 512)));
});

test("compaction: 判定规则——唯一最高才绑，并列或不够就报错", () => {
  assert.deepEqual(
    pickSession([{ sessionId: "sid-A", hits: 5 }, { sessionId: "sid-B", hits: 2 }]),
    { kind: "hit", sessionId: "sid-A", hits: 5 },
  );
  assert.equal(pickSession([{ sessionId: "sid-A", hits: 1 }]).kind, "none");
  assert.equal(pickSession([]).kind, "none");
  const tied = pickSession([{ sessionId: "sid-A", hits: 4 }, { sessionId: "sid-B", hits: 4 }]);
  assert.equal(tied.kind, "tied");
  assert.deepEqual(tied.kind === "tied" ? tied.candidates : [], ["sid-A", "sid-B"]);
  assert.equal(MIN_FINGERPRINT_HITS, 2);
});

test("compaction: 压缩指令是中文、不提协议细节", () => {
  assert.match(COMPACTION_PROMPT, /摘要/);
  assert.ok(!COMPACTION_PROMPT.includes("```"));
  assert.ok(!/[A-Za-z]{6,}/.test(COMPACTION_PROMPT), "不要冒英文术语");
});
