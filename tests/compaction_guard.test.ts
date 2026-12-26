import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPACTION_PROMPT,
  MIN_FINGERPRINT_HITS,
  PREFIX_PROMPT,
  compactionBlob,
  compactionKind,
  compactionSummary,
  handoverTranscript,
  pickSession,
  probesOf,
  textOf,
} from "../src/compaction_guard.ts";
import { buildHandoverPrompt } from "../src/tool_prompt.ts";

const sys = { role: "system", content: "You are a context summarization assistant. Summarize." };

test("compaction: 三种压缩请求都认出来（措辞照 pi 源码，别对调）", () => {
  // SUMMARIZATION_PROMPT（compaction.js:382）
  assert.equal(
    compactionKind([sys, { role: "user", content: "The messages above are a conversation to summarize. Create a structured context checkpoint summary." }]),
    "history",
  );
  // UPDATE_SUMMARIZATION_PROMPT（compaction.js:450）
  assert.equal(
    compactionKind([
      sys,
      { role: "user", content: "The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags." },
    ]),
    "update",
  );
  // TURN_PREFIX_SUMMARIZATION_PROMPT（compaction.js:669）
  assert.equal(
    compactionKind([
      sys,
      { role: "user", content: "# Conversation\n[User]: …\n\n# Instructions\nThe messages above are earlier context from an ongoing conversation. Later messages are stored separately." },
    ]),
    "prefix",
    "这句是 turn-prefix，不是 update",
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

test("compaction: 历史/更新用全量交接指令，turn-prefix 用短指令", () => {
  // 实测：只说「上面这段对话」网页模型会只写最近几轮，必须让它「阅读全文」
  assert.match(COMPACTION_PROMPT, /阅读全文/);
  assert.match(COMPACTION_PROMPT, /交接摘要/);
  assert.match(COMPACTION_PROMPT, /下一个模型/);
  assert.ok(COMPACTION_PROMPT.split("\n").length <= 3, "不要写成规则清单");
  // turn-prefix 只要这一轮开头，用全量指令会让 pi 存两份重复摘要
  assert.match(PREFIX_PROMPT, /前一段/);
  assert.notEqual(PREFIX_PROMPT, COMPACTION_PROMPT);
});

test("compaction: 从 pi 下一轮请求里取出 <summary> 当开场", () => {
  const marker = "The conversation history before this point was compacted into the following summary:";
  const blob = `${marker}\n\n<summary>\n目标：改压缩提示词\n\n下一步：跑测试\n</summary>`;
  assert.equal(compactionSummary([{ role: "user", content: blob }, { role: "user", content: "接着改" }]), "目标：改压缩提示词\n\n下一步：跑测试");
  // 没有这条标记 = 没压缩过
  assert.equal(compactionSummary([{ role: "user", content: "普通一句话" }]), null);
  // 标记在、但 <summary> 标签被吃掉：退回取标记后面的全文
  assert.equal(compactionSummary([{ role: "user", content: `${marker} 只有正文` }]), "只有正文");
  // 多条都带标记：取最后一条（最新的那次压缩）
  assert.equal(
    compactionSummary([
      { role: "user", content: `${marker}\n\n<summary>旧的</summary>` },
      { role: "user", content: `${marker}\n\n<summary>新的</summary>` },
    ]),
    "新的",
  );
});

test("compaction: 真实 pi 样本（/tmp/pi-cpt-test/summary-body.json）的形状被认成 prefix", () => {
  // 实测样本形状：system 定盘 + user parts 数组（整段历史序列化成一条 text part）。
  // 这条 user 文案里带 "earlier context" → 判成 prefix（turn-prefix 短指令，不跟全量摘要重复）。
  const messages = [
    {
      role: "system",
      content: "You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.",
    },
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "# Conversation\n[User]: 第3轮。…\n\n# Instructions\nThe messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.\n\nCreate a concise checkpoint…",
        },
      ],
    },
  ];
  assert.equal(compactionKind(messages), "prefix", "真实样本是 turn-prefix，不是全量摘要");
  // 这段历史就是发给指纹匹配用的 blob：system 不参与、user 的 parts 文本要进得去。
  assert.equal(
    compactionBlob(messages),
    "# Conversation\n[User]: 第3轮。…\n\n# Instructions\nThe messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.\n\nCreate a concise checkpoint…",
    "blob 只取非 system 消息的文本",
  );
});

test("compaction: 截断的 <summary>（只有开头标签）剥掉标签取正文", () => {
  const marker = "The conversation history before this point was compacted into the following summary:";
  assert.equal(
    compactionSummary([{ role: "user", content: `${marker}\n\n<summary>目标：改压缩提示词` }]),
    "目标：改压缩提示词",
  );
});

test("compaction: 嵌套 <summary> 取最外层配对", () => {
  const marker = "The conversation history before this point was compacted into the following summary:";
  assert.equal(
    compactionSummary([{ role: "user", content: `${marker}\n\n<summary>外<summary>内</summary></summary>` }]),
    "外<summary>内</summary>",
  );
});

test("compaction: 摘要标签被站点渲染吃掉时退回标记后的全文", () => {
  const marker = "The conversation history before this point was compacted into the following summary:";
  assert.equal(compactionSummary([{ role: "user", content: `${marker} 只有正文` }]), "只有正文");
});

test("handover: 摘要在前，对话文本接在后面，不再加「用户的话：」标记", () => {
  const prompt = buildHandoverPrompt("目标：改压缩提示词\n下一步：跑测试", "用户：继续做");
  // 顺序：开场 → 摘要 → 对话文本
  assert.ok(prompt.startsWith("接着上面这段继续做。\n\n"), "开场在最前");
  assert.ok(prompt.includes("\n\n目标：改压缩提示词\n下一步：跑测试\n\n用户：继续做"), "摘要在前、对话在后");
  assert.ok(!prompt.includes("用户的话："), "不再加「用户的话：」标记");
  // 没对话文本时不拼空段
  assert.equal(buildHandoverPrompt("摘要", "   "), "接着上面这段继续做。\n\n摘要");
});

test("handover: 对话文本只取 user/assistant 文本 + 工具调用命令，不要工具结果/system/摘要标记", () => {
  const marker = "The conversation history before this point was compacted into the following summary:";
  const messages = [
    { role: "system", content: "pi 自己的系统提示词" },
    { role: "user", content: `${marker}\n\n<summary>旧摘要</summary>` },
    { role: "user", content: "先看下目录" },
    {
      role: "assistant",
      content: "我看一眼。",
      tool_calls: [{ function: { name: "bash", arguments: '{"command":"ls -la"}' } }],
    },
    { role: "tool", tool_call_id: "call_1", content: "总用量 12\n一大堆源码 dump" },
    { role: "assistant", content: "目录看完了。" },
    { role: "user", content: "现在做下一件事" },
  ];
  const transcript = handoverTranscript(messages);
  assert.ok(transcript.includes("用户：先看下目录"), "用户的话在");
  assert.ok(transcript.includes("助手：我看一眼。"), "助手的话在");
  assert.ok(transcript.includes("```bash\nls -la\n```"), "工具调用命令本身还原成代码块（纯 bash，不是 JSON）");
  assert.ok(transcript.includes("助手：目录看完了。"), "后面的助手话在");
  assert.ok(transcript.includes("用户：现在做下一件事"), "最后一句用户话在");
  assert.ok(!transcript.includes("总用量 12"), "工具结果不要");
  assert.ok(!transcript.includes("pi 自己的系统提示词"), "system 不要");
  assert.ok(!transcript.includes("旧摘要"), "摘要标记那条不进对话文本（摘要另外拼最前面）");
  assert.ok(!transcript.includes(marker), "标记不要");
  // 对话从摘要那条之后开始，摘要前的旧消息不取
  const withOld = [
    { role: "user", content: "摘要前面的老消息" },
    ...messages,
  ];
  assert.ok(!handoverTranscript(withOld).includes("摘要前面的老消息"), "对话文本从摘要之后开始");
});

test("handover: 工具调用参数自带三反引号时围栏加长（不撕开代码块）", () => {
  const messages = [
    { role: "user", content: "先跑一下" },
    {
      role: "assistant",
      content: "好",
      tool_calls: [{ function: { name: "bash", arguments: '{"command":"echo \\"```\\" > /tmp/x"}' } }],
    },
    { role: "user", content: "继续" },
  ];
  const transcript = handoverTranscript(messages);
  assert.ok(transcript.includes("````bash\n"), "围栏加长到四个反引号");
  assert.ok(transcript.includes("\n````"), "闭合也加长");
  assert.equal((transcript.match(/^```[^`]/gm) ?? []).length, 0, "没有用三反引号开头的围栏");
});

test("handover: 工具调用在历史里是纯 bash 命令，不是 JSON 外壳", () => {
  const messages = [
    { role: "user", content: "跑测试" },
    {
      role: "assistant",
      content: "好",
      tool_calls: [{ function: { name: "bash", arguments: '{"command":"cd /x && npm test 2>&1 | tail -80"}' } }],
    },
    {
      role: "assistant",
      content: "写个文件",
      tool_calls: [{ function: { name: "bash", arguments: '{"command":"cat > a.txt <<\'EOF\'\\n第一行\\nEOF"}' } }],
    },
    { role: "user", content: "继续" },
  ];
  const transcript = handoverTranscript(messages);
  assert.ok(transcript.includes("```bash\ncd /x && npm test 2>&1 | tail -80\n```"), "单行命令是裸的");
  assert.ok(!transcript.includes('"command"'), "没有 JSON 外壳");
  assert.ok(!transcript.includes('\\"'), "没有转义引号");
  assert.ok(transcript.includes("cat > a.txt <<'EOF'\n第一行\nEOF"), "多行命令是真换行，不是 \\n");
});
