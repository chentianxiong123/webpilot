import assert from "node:assert/strict";
import test from "node:test";
import { parseToolBlocks } from "../src/tool_format.ts";

for (let i = 0; i < 60; i += 1) {
  test(`parseToolBlocks 中文/英文单行参数 ${i}`, () => {
    const keyword = i % 2 === 0 ? "工具" : "Tool";
    const parsed = parseToolBlocks(`${keyword} Bash\ncommand=echo ${i}`);
    assert.deepEqual(parsed.calls, [{ name: "Bash", arguments: { command: `echo ${i}` } }]);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 多个工具块 ${i}`, () => {
    const text = `工具 Bash\ncommand=echo ${i}\n\n工具 Read\npath=src/${i}.ts`;
    const parsed = parseToolBlocks(text);
    assert.equal(parsed.calls.length, 2);
    assert.equal(parsed.calls[0]!.arguments.command, `echo ${i}`);
    assert.equal(parsed.calls[1]!.arguments.path, `src/${i}.ts`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 正文混排 ${i}`, () => {
    const text = `开头 ${i}\n工具 Bash\ncommand=echo ${i}\n\n结尾 ${i}`;
    const parsed = parseToolBlocks(text);
    assert.match(parsed.text, new RegExp(`开头 ${i}`));
    assert.match(parsed.text, new RegExp(`结尾 ${i}`));
    assert.equal(parsed.calls.length, 1);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 引号与转义 ${i}`, () => {
    const text = `工具 Write\npath="a${i}.txt"\ncontent="line1\\nline2"`;
    const parsed = parseToolBlocks(text);
    assert.equal(parsed.calls[0]!.arguments.path, `a${i}.txt`);
    assert.equal(parsed.calls[0]!.arguments.content, "line1\nline2");
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 空值参数 ${i}`, () => {
    const parsed = parseToolBlocks(`工具 Write\npath=x${i}\ncontent=`);
    assert.deepEqual(parsed.calls[0]!.arguments, { path: `x${i}`, content: "" });
  });
}

const names = ["Bash", "bash", "web-search", "tool_2", "A1", "compile_all"];
for (const [i, name] of names.entries()) {
  for (let j = 0; j < 4; j += 1) {
    test(`parseToolBlocks OpenAI 工具名 ${name} ${i}-${j}`, () => {
      const parsed = parseToolBlocks(`工具 ${name}\ncommand=x`);
      assert.equal(parsed.calls[0]?.name, name);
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
  const text = '工具 edit\npath=/tmp/a.txt\nedits=[{"oldText":"foo","newText":"bar"}]';
  const parsed = parseToolBlocks(text, [EDIT_TOOL]);
  assert.deepEqual(parsed.calls[0]!.arguments, { path: "/tmp/a.txt", edits: [{ oldText: "foo", newText: "bar" }] });
});

test("parseToolBlocks: 网页排版把直引号换成弯引号后仍能解析数组", () => {
  // 真实站点（New API 游乐场）markdown 会把 " 渲染成 “ ”，抓回来必须还原
  const text = '工具 edit\npath=/tmp/a.txt\nedits=[{“oldText”:“foo”,“newText”:“bar”}]';
  const parsed = parseToolBlocks(text, [EDIT_TOOL]);
  assert.deepEqual(parsed.calls[0]!.arguments, { path: "/tmp/a.txt", edits: [{ oldText: "foo", newText: "bar" }] });
});

test("parseToolBlocks: 字符串参数里的弯引号还原成直引号（写 JSON/代码不能损坏）", () => {
  const text = '工具 write\npath=/tmp/j.json\ncontent={“a”:1}';
  const parsed = parseToolBlocks(text, [WRITE_TOOL]);
  assert.equal(parsed.calls[0]!.arguments.content, '{"a":1}');
});
