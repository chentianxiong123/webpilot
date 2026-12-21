import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_CONTEXT, runTool, toolNames } from "../src/executor.ts";
import { ToolError } from "../src/errors.ts";
import {
  assistantToolCallsMessage,
  lastToolMessages,
  lastUserText,
  makeChatCompletion,
  toolResultMessage,
} from "../src/openai.ts";
import {
  buildOpenAiToolCall,
  parseOpenAiToolArguments,
  parseToolBlocks,
  type ToolDefinition,
} from "../src/tool_format.ts";

const tools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "Bash",
      parameters: { properties: { command: { type: "string" }, timeout: { type: "integer" }, dry: { type: "boolean" } } },
    },
  },
];

async function withTmp(fn: (dir: string, ctx: typeof DEFAULT_CONTEXT) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    await fn(dir, { ...DEFAULT_CONTEXT, workdir: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("tool_format: 中文/英文工具行 + key=value", () => {
  const a = parseToolBlocks("工具 Bash\ncommand=echo hello");
  assert.deepEqual(a.calls, [{ name: "Bash", arguments: { command: "echo hello" } }]);
  assert.equal(a.text, "");
  const b = parseToolBlocks("Tool Bash\ncommand=echo hello");
  assert.deepEqual(b.calls, [{ name: "Bash", arguments: { command: "echo hello" } }]);
});

test("tool_format: 引号、转义、正文与多工具", () => {
  const text = [
    "先说一句",
    "工具 Write",
    'file_path="C:/tmp/a.txt"',
    "content=line1\\nline2",
    "",
    "工具 Bash",
    "command=echo 2",
    "",
    "结束后正文",
  ].join("\n");
  const parsed = parseToolBlocks(text);
  assert.equal(parsed.calls.length, 2);
  assert.equal(parsed.calls[0]!.name, "Write");
  assert.deepEqual(parsed.calls[0]!.arguments, { file_path: "C:/tmp/a.txt", content: "line1\nline2" });
  assert.deepEqual(parsed.calls[1]!.arguments, { command: "echo 2" });
  assert.match(parsed.text, /先说一句/);
  assert.match(parsed.text, /结束后正文/);
});

test("tool_format: 按 schema 转 integer/number/boolean", () => {
  const parsed = parseToolBlocks("工具 Bash\ntimeout=30\ndry=true\ncommand=echo hi", tools);
  assert.deepEqual(parsed.calls[0]!.arguments, { timeout: 30, dry: true, command: "echo hi" });
});

test("tool_format: 空值、无工具、正文里的工具关键词", () => {
  assert.deepEqual(parseToolBlocks("工具 Write\nfile_path=x\ncontent=").calls[0]!.arguments, { file_path: "x", content: "" });
  assert.deepEqual(parseToolBlocks("没有工具"), { text: "没有工具", calls: [] });
  const mixed = parseToolBlocks("正文提到 工具 Bash 但不是工具块");
  assert.equal(mixed.calls.length, 0);
  assert.match(mixed.text, /工具 Bash/);
});

test("tool_format: OpenAI tool_calls 构造与参数解析", () => {
  const call = buildOpenAiToolCall({ name: "Bash", arguments: { command: "ls" } }, "call_1");
  assert.deepEqual(call, {
    id: "call_1",
    type: "function",
    function: { name: "Bash", arguments: '{"command":"ls"}' },
  });
  assert.deepEqual(parseOpenAiToolArguments(call), { command: "ls" });
  assert.throws(() => parseOpenAiToolArguments({ ...call, function: { name: "Bash", arguments: "[]" } }), ToolError);
  assert.throws(() => parseOpenAiToolArguments({ ...call, function: { name: "Bash", arguments: "{oops" } }), ToolError);
});

test("openai: 消息构造与请求摘要", () => {
  const call = buildOpenAiToolCall({ name: "Bash", arguments: { command: "ls" } }, "call_1");
  const messages = [
    { role: "system" as const, content: "sys" },
    { role: "user" as const, content: "先做这个" },
    assistantToolCallsMessage([call]),
    toolResultMessage("call_1", "ok"),
  ];
  assert.equal(lastUserText(messages), "先做这个");
  assert.equal(lastToolMessages(messages).length, 1);
  const response = makeChatCompletion("web", assistantToolCallsMessage([call]));
  assert.equal(response.object, "chat.completion");
  assert.equal(response.choices[0]!.finish_reason, "tool_calls");
  assert.equal(response.choices[0]!.message.tool_calls?.[0]!.id, "call_1");
});

test("executor: write/read 在 workdir 内可用", async () => {
  await withTmp(async (dir, ctx) => {
    await runTool("write", { path: "sub/a.txt", content: "hi 你好" }, ctx);
    const { readFile } = await import("node:fs/promises");
    assert.equal(await runTool("read", { path: "sub/a.txt" }, ctx), "hi 你好");
    assert.equal(await readFile(join(dir, "sub/a.txt"), "utf8"), "hi 你好");
  });
});

test("executor: edit 精确替换、唯一性、重叠、缺失全部拒绝", async () => {
  await withTmp(async (_dir, ctx) => {
    await runTool("write", { path: "a.txt", content: "alpha\nbeta\ngamma" }, ctx);
    const out = await runTool("edit", {
      path: "a.txt",
      edits: [{ oldText: "beta", newText: "BETA" }, { oldText: "gamma", newText: "G" }],
    }, ctx);
    assert.match(out, /Successfully replaced 2 block/);
    await assert.rejects(() => runTool("edit", { path: "a.txt", edits: [{ oldText: "missing", newText: "x" }] }, ctx), /不存在/);
    await runTool("write", { path: "dup.txt", content: "x x" }, ctx);
    await assert.rejects(() => runTool("edit", { path: "dup.txt", edits: [{ oldText: "x", newText: "y" }] }, ctx), /不唯一/);
    await assert.rejects(() => runTool("edit", {
      path: "a.txt",
      edits: [{ oldText: "alpha", newText: "A" }, { oldText: "lpha", newText: "B" }],
    }, ctx), /重叠/);
  });
});

test("executor: 路径越界、未知工具拒绝；默认工具集是 pi 的 4 个", async () => {
  await withTmp(async (_dir, ctx) => {
    await assert.rejects(() => runTool("read", { path: "../etc/passwd" }, ctx), /越出工作目录/);
    await assert.rejects(() => runTool("nope.run", {}, ctx), ToolError);
    assert.deepEqual(toolNames(), ["bash", "edit", "read", "write"]);
    assert.match(await runTool("Write", { path: "x.txt", content: "x" }, ctx), /Successfully wrote/);
    assert.equal(await runTool("Read", { path: "x.txt" }, ctx), "x");
  });
});

test("executor: bash 返回退出码与输出，支持超时", async () => {
  await withTmp(async (_dir, ctx) => {
    const out = await runTool("bash", { command: "printf hello; printf err >&2; exit 3" }, ctx);
    assert.match(out, /Command exited with code 3/);
    assert.match(out, /hello/);
    assert.match(out, /err/);
    assert.match(await runTool("bash", { command: "sleep 3", timeout: 1 }, ctx), /Command timed out after 1 seconds/);
  });
});

test("toolDefinitions: 网页工具块按 schema 转换 integer/array", async () => {
  const { toolDefinitions } = await import("../src/executor.ts");
  const { parseToolBlocks } = await import("../src/tool_format.ts");
  const definitions = toolDefinitions();
  const read = parseToolBlocks("工具 Read\npath=a.txt\noffset=2\nlimit=3", definitions);
  assert.deepEqual(read.calls[0]!.arguments, { path: "a.txt", offset: 2, limit: 3 });
  const edit = parseToolBlocks('工具 Edit\npath=a.txt\nedits=[{"oldText":"a","newText":"b"}]', definitions);
  assert.deepEqual(edit.calls[0]!.arguments, { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] });
  const multiline = parseToolBlocks('工具 Edit\npath=a.txt\nedits=[{"oldText":"a\\nb","newText":"c\\nd"}]', definitions);
  assert.deepEqual(multiline.calls[0]!.arguments, { path: "a.txt", edits: [{ oldText: "a\nb", newText: "c\nd" }] });
});
