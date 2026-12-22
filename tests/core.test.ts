import assert from "node:assert/strict";
import test from "node:test";
import { normPromptText, promptVariants } from "../src/chatpage.ts";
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
  {
    type: "function",
    function: {
      name: "Read",
      parameters: { properties: { path: { type: "string" }, offset: { type: "integer" }, limit: { type: "integer" } } },
    },
  },
  {
    type: "function",
    function: {
      name: "Edit",
      parameters: { properties: { path: { type: "string" }, edits: { type: "array" } } },
    },
  },
];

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

test("tool_format: 大小写不敏感匹配 schema，转换 integer/array", () => {
  const read = parseToolBlocks("工具 Read\npath=a.txt\noffset=2\nlimit=3", tools);
  assert.deepEqual(read.calls[0]!.arguments, { path: "a.txt", offset: 2, limit: 3 });
  const edit = parseToolBlocks('工具 Edit\npath=a.txt\nedits=[{"oldText":"a","newText":"b"}]', tools);
  assert.deepEqual(edit.calls[0]!.arguments, { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] });
  const multiline = parseToolBlocks('工具 Edit\npath=a.txt\nedits=[{"oldText":"a\\nb","newText":"c\\nd"}]', tools);
  assert.deepEqual(multiline.calls[0]!.arguments, { path: "a.txt", edits: [{ oldText: "a\nb", newText: "c\nd" }] });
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

test("tool_format: markdown 代码围栏里的 工具 行不得误判成工具块", () => {
  const text = [
    "普通文字",
    "```bash",
    "工具 Bash",
    "command=rm -rf /",
    "```",
    "结束文字",
  ].join("\n");
  const parsed = parseToolBlocks(text);
  assert.equal(parsed.calls.length, 0);
  assert.match(parsed.text, /工具 Bash/);
  assert.match(parsed.text, /```bash/);
});

test("normPromptText: 网页 markdown 渲染后的用户消息仍能与原文比对", () => {
  assert.equal(
    normPromptText("可用工具：\n\n1. bash - 执行命令\n2. read - 读文件"),
    normPromptText("可用工具：\n1. bash - 执行命令\n2. read - 读文件"),
  );
  // 渲染成 <ol><li> 后 innerText 不含 "1." 前缀
  assert.equal(
    normPromptText("可用工具：\n1. bash - 执行命令\n2. read - 读文件"),
    normPromptText("可用工具：\n\nbash - 执行命令\nread - 读文件"),
  );
  assert.equal(normPromptText("## 标题\n- 项一\n> 引用"), normPromptText("标题\n项一\n引用"));
});

test("promptVariants: 站点折叠换行（保留 1.）与渲染成列表（丢掉 1.）都能匹配", () => {
  const prompt = "可用工具：\n1. bash - 执行命令\n- 参数 key=value";
  // 站点 A：white-space:normal，换行折叠成空格，但 "1." 仍在
  const siteA = "可用工具： 1. bash - 执行命令 - 参数 key=value";
  // 站点 B：markdown 渲染，<ol><li> 的序号不出现在 innerText 里
  const siteB = "可用工具： bash - 执行命令 参数 key=value";
  const keys = promptVariants(prompt);
  const hit = (text: string) => promptVariants(text).some((r) => keys.some((k) => r.includes(k)));
  assert.equal(hit(siteA), true);
  assert.equal(hit(siteB), true);
  assert.equal(hit("完全无关的文本"), false);
});
