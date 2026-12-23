import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPACTION_PROMPT,
  MIN_FINGERPRINT_HITS,
  compactionBlob,
  compactionKind,
  pickSession,
  probesOf,
  textOf,
} from "../src/compaction_guard.ts";

const sys = { role: "system", content: "You are a context summarization assistant. Summarize." };

test("compaction: 三种压缩请求都认出来（首压实测是 update 那类措辞）", () => {
  assert.equal(compactionKind([sys, { role: "user", content: "Here is the conversation to summarize:\n\n..." }]), "history");
  assert.equal(
    compactionKind([
      sys,
      { role: "user", content: "# Conversation\n[User]: …\n\n# Instructions\nThe messages above are earlier context from an ongoing conversation." },
    ]),
    "update",
    "实测首压用的是这句",
  );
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
  // system 是定盘星：普通对话没有这条 system 就不会被认成压缩
  assert.equal(compactionKind([{ role: "system", content: "You are a coding assistant." }, { role: "user", content: "summarize this" }]), null);
});

test("compaction: content 是 parts 数组时也能认（pi 的图片/文本混排）", () => {
  const kind = compactionKind([
    { role: "system", content: [{ type: "text", text: "You are a context summarization assistant." }] },
    {
      role: "user",
      content: [
        { type: "text", text: "conversation to summarize" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
      ],
    },
  ]);
  assert.equal(kind, "history");
});

test("compaction: 指纹取每条开头 40 字，跳过 system 和太短的话", () => {
  const probes = probesOf([
    { role: "system", content: "You are a coding assistant." },
    { role: "user", content: "收到" },
    { role: "user", content: "帮我把 src/targets.ts 里的会话判定改成只看会话池，不许看 DOM 条数。" },
  ]);
  assert.equal(probes.length, 1);
  assert.equal(probes[0], "帮我把 src/targets.ts 里的会话判定改成只看会话池，不许看 DOM 条数。".slice(0, 40));
});

test("compaction: 压缩 payload 是一整段序列化文本，指纹要靠子串找", () => {
  // 实测形状：messages = [system, user([{type:"text", text:"# Conversation\n[User]: …"}])]
  const userText = "帮我把会话判定改成只看会话池，不许看 DOM 条数。";
  const answerText = "好的，我改了 targets.ts 里的判定条件。";
  const blob = `# Conversation\n[User]: ${userText}\n\n[Assistant]: ${answerText}\n\n## Progress So Far\n- …`;
  const probes = probesOf([
    { role: "user", content: userText },
    { role: "assistant", content: answerText },
  ]);
  assert.equal(probes.length, 2);
  assert.ok(probes.every((probe) => blob.includes(probe)), "两条指纹都要能在 blob 里按子串找到");

  // 反过来：整条消息的文本 ≠ blob 里的片段，所以按整条比是找不到的（上一版就死在这）
  assert.ok(!blob.includes(textOf({ content: "# Conversation" }) + "x"));
  assert.equal(compactionBlob([sys, { role: "user", content: userText }]), userText);
});

test("compaction: 判定规则——唯一最高才绑，并列或不够就报错", () => {
  assert.deepEqual(
    pickSession([{ sessionId: "sid-A", hits: 5 }, { sessionId: "sid-B", hits: 2 }]),
    { kind: "hit", sessionId: "sid-A", hits: 5 },
  );
  assert.equal(pickSession([{ sessionId: "sid-A", hits: 0 }]).kind, "none");
  assert.deepEqual(pickSession([{ sessionId: "sid-A", hits: 1 }]), { kind: "hit", sessionId: "sid-A", hits: 1 });
  assert.equal(pickSession([]).kind, "none");
  const tied = pickSession([{ sessionId: "sid-A", hits: 4 }, { sessionId: "sid-B", hits: 4 }]);
  assert.equal(tied.kind, "tied");
  assert.deepEqual(tied.kind === "tied" ? tied.candidates : [], ["sid-A", "sid-B"]);
  assert.equal(MIN_FINGERPRINT_HITS, 1);
});

test("compaction: 压缩指令是中文、不提协议细节", () => {
  assert.match(COMPACTION_PROMPT, /摘要/);
  assert.ok(!COMPACTION_PROMPT.includes(String.fromCharCode(96)));
  assert.ok(!/[A-Za-z]{6,}/.test(COMPACTION_PROMPT), "不要冒英文术语");
});

test("compaction: 压缩指令要求从头到尾全量总结", () => {
  assert.match(COMPACTION_PROMPT, /第一句/);
  assert.match(COMPACTION_PROMPT, /从头到尾/);
  assert.match(COMPACTION_PROMPT, /不要只写最近/);
  assert.ok(COMPACTION_PROMPT.split("\n").length <= 3, "不要写成规则清单");
});
