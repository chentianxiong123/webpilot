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
