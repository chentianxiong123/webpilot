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
    const parsed = parseToolBlocks("```" + name + "\necho " + i + "\n```", TOOLS);
    assert.deepEqual(parsed.calls, [{ name: "bash", arguments: { command: `echo ${i}` } }]);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 多个工具块 ${i}`, () => {
    const text = "```bash\necho " + i + "\n```\n\n```read\n" + JSON.stringify({ path: `src/${i}.ts` }) + "\n```";
    const parsed = parseToolBlocks(text, TOOLS);
    assert.equal(parsed.calls.length, 2);
    assert.equal(parsed.calls[0]!.arguments.command, `echo ${i}`);
    assert.equal(parsed.calls[1]!.arguments.path, `src/${i}.ts`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`parseToolBlocks 正文混排 ${i}`, () => {
    // bash 块里就是命令本身（JSON 参数一律不收）
    const text = `开头 ${i}\n\n\`\`\`bash\necho ${i}\n\`\`\`\n\n结尾 ` + i;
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
      // bash 块写裸命令，别的工具写 JSON 参数（bash 块里的 JSON 一律不收）
      const body = name.toLowerCase() === "bash" ? "echo x" : JSON.stringify({ command: "x" });
      const parsed = parseToolBlocks("```" + name + "\n" + body + "\n```", TOOLS);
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

// 真机实测：模型习惯在命令后面补一句「请把这些输出发给我」「这样对吗？对的话我先跑」。
// 以前按「块后面还有正文 = 讲解」拦，结果一半的轮次工具调用=0，白丢一整轮。
// 用户定的口径：里面有什么就执行什么。
test("parseToolBlocks: 命令后面还有正文，照样当调用（真机就是这么写的）", () => {
  const one = parseToolBlocks("要先这样跑：\n```bash\nls -la\n```\n请把这些输出发给我。", TOOLS);
  assert.equal(one.calls.length, 1, "块后面的话不影响执行");
  assert.equal(one.calls[0]!.arguments.command, "ls -la");
  assert.ok(one.text.includes("请把这些输出发给我"), "块外的话留在正文里");

  // 真机那条：两个命令块 + 后面一句「请把这两条输出发我。」
  const two = parseToolBlocks(
    "改成行数校验：\n```bash\necho 一\n```\n```bash\necho 二\n```\n请把这两条输出发我。",
    TOOLS,
  );
  assert.equal(two.calls.length, 2, "两个块就是两条命令");
  assert.deepEqual(two.calls.map((c) => c.arguments.command), ["echo 一", "echo 二"]);
});

test("parseToolBlocks: 裸命令不看 JSON 形状的块（那是在尝试写 JSON，解析失败就是失败）", () => {
  assert.equal(parseToolBlocks("```bash\n[\"ls\"]\n```", TOOLS).calls.length, 0);
  assert.equal(parseToolBlocks("```bash\n{command: ls}\n```", TOOLS).calls.length, 0);
});

