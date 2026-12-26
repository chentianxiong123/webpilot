import assert from "node:assert/strict";
import test from "node:test";
import { parseToolBlocks } from "../src/tool_format.ts";

const TOOLS = [
  { type: "function" as const, function: { name: "bash", parameters: { type: "object" as const, properties: { command: { type: "string" as const } } } } },
  { type: "function" as const, function: { name: "read", parameters: { type: "object" as const, properties: { path: { type: "string" as const } } } } },
  { type: "function" as const, function: { name: "write", parameters: { type: "object" as const, properties: { path: { type: "string" as const }, content: { type: "string" as const } } } } },
];

for (let i = 0; i < 60; i += 1) {
  test(`parseToolBlocks 代码块工具调用 ${i}`, () => {
    const name = i % 2 === 0 ? "bash" : "BASH";
    const parsed = parseToolBlocks("```" + name + "\n" + JSON.stringify({ command: `echo ${i}` }) + "\n```", TOOLS);
    assert.deepEqual(parsed.calls, [{ name: "bash", arguments: { command: `echo ${i}` } }]);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 多个工具块 ${i}`, () => {
    const text = "```bash\n" + JSON.stringify({ command: `echo ${i}` }) + "\n```\n\n```read\n" + JSON.stringify({ path: `src/${i}.ts` }) + "\n```";
    const parsed = parseToolBlocks(text, TOOLS);
    assert.equal(parsed.calls.length, 2);
    assert.equal(parsed.calls[0]!.arguments.command, `echo ${i}`);
    assert.equal(parsed.calls[1]!.arguments.path, `src/${i}.ts`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 正文混排 ${i}`, () => {
    const text = `开头 ${i}\n\n\`\`\`bash\n` + JSON.stringify({ command: `echo ${i}` }) + "\n```\n\n结尾 " + i;
    const parsed = parseToolBlocks(text, TOOLS);
    assert.match(parsed.text, new RegExp(`开头 ${i}`));
    assert.match(parsed.text, new RegExp(`结尾 ${i}`));
    assert.equal(parsed.calls.length, 1);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 空内容参数 ${i}`, () => {
    const parsed = parseToolBlocks("```write\n" + JSON.stringify({ path: `x${i}`, content: "" }) + "\n```", TOOLS);
    assert.deepEqual(parsed.calls[0]!.arguments, { path: `x${i}`, content: "" });
  });
}

const names = ["read", "READ", "bash", "write"];
for (const [i, name] of names.entries()) {
  for (let j = 0; j < 4; j += 1) {
    test(`parseToolBlocks 大小写不敏感 ${name} ${i}-${j}`, () => {
      const parsed = parseToolBlocks("```" + name + "\n" + JSON.stringify({ command: "x" }) + "\n```", TOOLS);
      assert.equal(parsed.calls[0]?.name, name.toLowerCase());
    });
  }
}

const EDIT_TOOL = {
  type: "function" as const,
  function: {
    name: "edit",
    parameters: {
      type: "object" as const,
      properties: {
        path: { type: "string" as const },
        edits: { type: "array" as const, items: { type: "object" as const, properties: { oldText: { type: "string" as const }, newText: { type: "string" as const } } } },
      },
      required: ["path", "edits"],
    },
  },
};

const WRITE_TOOL = {
  type: "function" as const,
  function: {
    name: "write",
    parameters: { type: "object" as const, properties: { path: { type: "string" as const }, content: { type: "string" as const } }, required: ["path", "content"] },
  },
};

test("parseToolBlocks: 数组参数按 schema 还原成数组（pi 的 edit.edits）", () => {
  const text = '```edit\n' + JSON.stringify({ path: "/tmp/a.txt", edits: [{ oldText: "foo", newText: "bar" }] }) + "\n```";
  const parsed = parseToolBlocks(text, [EDIT_TOOL]);
  assert.deepEqual(parsed.calls[0]!.arguments, { path: "/tmp/a.txt", edits: [{ oldText: "foo", newText: "bar" }] });
});

test("parseToolBlocks: 网页排版把直引号换成弯引号后仍能解析数组", () => {
  // 真实站点（New API 游乐场）markdown 会把 " 渲染成 “ ”，抓回来必须还原
  const text = '```edit\n{“path”: “/tmp/a.txt”, “edits”: [{“oldText”:“foo”,“newText”:“bar”}]}\n```';
  const parsed = parseToolBlocks(text, [EDIT_TOOL]);
  assert.deepEqual(parsed.calls[0]!.arguments, { path: "/tmp/a.txt", edits: [{ oldText: "foo", newText: "bar" }] });
});

test("parseToolBlocks: 字符串参数里的弯引号还原成直引号（写 JSON/代码不能损坏）", () => {
  const text = '```write\n{“path”:“/tmp/j.json”,“content”:“{“a”:1}”}\n```';
  const parsed = parseToolBlocks(text, [WRITE_TOOL]);
  assert.equal(parsed.calls[0]!.arguments.content, '{"a":1}');
});

test("parseToolBlocks: 裸命令写法（纯 bash，不带 JSON）也认成 bash 调用", () => {
  const parsed = parseToolBlocks("```bash\ncd /x && npm test 2>&1 | tail -80\n```", TOOLS);
  assert.deepEqual(parsed.calls, [{ name: "bash", arguments: { command: "cd /x && npm test 2>&1 | tail -80" } }]);
  // 多行 heredoc 原样保留
  const heredoc = parseToolBlocks("```bash\ncat > a.txt <<'EOF'\n第一行\n第二行\nEOF\n```", TOOLS);
  assert.equal(heredoc.calls.length, 1);
  assert.ok(String(heredoc.calls[0]!.arguments.command).includes("第二行"));
});

test("parseToolBlocks: 只有带 command 参数的工具收裸命令；别的工具还是只认 JSON", () => {
  // read 的裸写法不认（它不是命令），留在正文里
  const parsed = parseToolBlocks("```read\n/tmp/a.txt\n```", TOOLS);
  assert.equal(parsed.calls.length, 0, "read 的裸写法不当调用");
  assert.ok(parsed.text.includes("/tmp/a.txt"), "留在正文里");
  // bash 的空块也不算
  assert.equal(parseToolBlocks("```bash\n\n```", TOOLS).calls.length, 0);
});

test("parseToolBlocks: 弯引号在裸命令里还原成直引号", () => {
  const parsed = parseToolBlocks("```bash\necho “你好”\n```", TOOLS);
  assert.equal(parsed.calls[0]!.arguments.command, 'echo "你好"');
});

test("parseToolBlocks: 有前后正文时，裸命令块不当调用（讲解格式，别去执行）", () => {
  const parsed = parseToolBlocks("要先这样跑：\n```bash\nrm -rf /tmp/x\n```\n跑完再看结果。", TOOLS);
  assert.equal(parsed.calls.length, 0, "有正文就是讲解");
  assert.ok(parsed.text.includes("rm -rf /tmp/x"), "原样留在正文里");
});

test("parseToolBlocks: 裸命令不看 JSON 形状的块（那是在尝试写 JSON，解析失败就是失败）", () => {
  assert.equal(parseToolBlocks("```bash\n[\"ls\"]\n```", TOOLS).calls.length, 0);
  assert.equal(parseToolBlocks("```bash\n{command: ls}\n```", TOOLS).calls.length, 0);
});

test("proseOnly: 流式只吐代码块外面的正文（工具调用不许当 content 吐一遍）", async () => {
  const { proseOnly } = await import("../src/tool_format.ts");
  // 纯工具调用：什么都不吐
  assert.equal(proseOnly("```bash\nls -la\n```"), "");
  // 正文 + 工具调用：只吐正文
  assert.equal(proseOnly("我先看看。\n\n```bash\nls -la\n```"), "我先看看。\n");
  // 未闭合的尾块：块里的内容不吐
  assert.equal(proseOnly("我先看看。\n\n```bash\nls"), "我先看看。\n");
  // 正在写的围栏（以反引号开头的最后一行）先扣着
  assert.equal(proseOnly("我先看看。\n``"), "我先看看。");
  // 普通代码块也不吐（它不是正文里的一段话）
  assert.equal(proseOnly("示例：\n```bash\necho hi\n```\n完事"), "示例：\n完事");
  // 没有代码块：原样
  assert.equal(proseOnly("就是一句话"), "就是一句话");
});
