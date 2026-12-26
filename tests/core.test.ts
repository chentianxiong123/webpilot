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
      name: "Write",
      parameters: { properties: { file_path: { type: "string" }, content: { type: "string" } } },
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

test("tool_format: 只认 markdown 代码块工具调用，旧协议不再识别", () => {
  const a = parseToolBlocks('```Bash\n{"command": "echo hello"}\n```', tools);
  assert.deepEqual(a.calls, [{ name: "Bash", arguments: { command: "echo hello" } }]);
  assert.equal(a.text, "");
  const old = parseToolBlocks("工具 Bash\ncommand=echo hello");
  assert.deepEqual(old.calls, []);
  assert.match(old.text, /工具 Bash/);
});

test("tool_format: 正文与多工具块", () => {
  const text = [
    "先说一句",
    "```Write",
    '{"file_path": "C:/tmp/a.txt", "content": "line1\\nline2"}',
    "```",
    "",
    "```bash",
    '{"command": "echo 2"}',
    "```",
    "结束后正文",
  ].join("\n");
  const parsed = parseToolBlocks(text, tools);
  assert.equal(parsed.calls.length, 2);
  assert.equal(parsed.calls[0]!.name, "Write");
  assert.deepEqual(parsed.calls[0]!.arguments, { file_path: "C:/tmp/a.txt", content: "line1\nline2" });
  assert.deepEqual(parsed.calls[1]!.arguments, { command: "echo 2" });
  assert.match(parsed.text, /先说一句/);
  assert.match(parsed.text, /结束后正文/);
});

test("tool_format: 按 schema 补正 integer/boolean", () => {
  const parsed = parseToolBlocks('```Bash\n{"timeout": "30", "dry": "true", "command": "echo hi"}\n```', tools);
  assert.deepEqual(parsed.calls[0]!.arguments, { timeout: 30, dry: true, command: "echo hi" });
});

test("tool_format: 大小写不敏感匹配 schema，数组参数按 schema 还原", () => {
  const read = parseToolBlocks('```Read\n{"path": "a.txt", "offset": 2, "limit": 3}\n```', tools);
  assert.deepEqual(read.calls[0]!.arguments, { path: "a.txt", offset: 2, limit: 3 });
  const edit = parseToolBlocks('```edit\n{"path": "a.txt", "edits": [{"oldText": "a", "newText": "b"}]}\n```', tools);
  assert.deepEqual(edit.calls[0]!.arguments, { path: "a.txt", edits: [{ oldText: "a", newText: "b" }] });
  const multiline = parseToolBlocks('```Edit\n{"path": "a.txt", "edits": [{"oldText": "a\\nb", "newText": "c\\nd"}]}\n```', tools);
  assert.deepEqual(multiline.calls[0]!.arguments, { path: "a.txt", edits: [{ oldText: "a\nb", newText: "c\nd" }] });
});

test("tool_format: 非工具围栏、破损围栏和正文里的旧关键词都不误判", () => {
  assert.equal(parseToolBlocks('```python\n{"path": "x"}\n```', tools).calls.length, 0);
  assert.equal(parseToolBlocks('```bash\n{"command": "ls"}\n```', tools).calls[0]!.arguments.command, "ls");
  const broken = parseToolBlocks('```bash\n{"command": "ls"}', tools);
  assert.equal(broken.calls.length, 0);
  assert.match(broken.text, /```bash/);
  const notObject = parseToolBlocks('```bash\n["ls"]\n```', tools);
  assert.equal(notObject.calls.length, 0);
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

test("tool_format: 语言标记不是工具名时整个代码块原样保留", () => {
  const text = [
    "普通文字",
    "```bash",
    "工具 Bash",
    "command=rm -rf /",
    "```",
    "结束文字",
  ].join("\n");
  const parsed = parseToolBlocks(text, tools);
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

test("tool_format: 模型把工具名写进 json 代码块时也能还原（包套形状）", () => {
  const tools2 = tools;
  const a = parseToolBlocks('```json\n{"tool": "Read", "arguments": {"path": "a.txt", "offset": "2"}}\n```', tools2);
  assert.deepEqual(a.calls, [{ name: "Read", arguments: { path: "a.txt", offset: 2 } }]);
  assert.equal(a.text, "");
  const b = parseToolBlocks('```JSON\n{"name": "Read", "args": {"path": "b.txt"}}\n```', tools2);
  assert.deepEqual(b.calls, [{ name: "Read", arguments: { path: "b.txt" } }]);
  const c = parseToolBlocks('```json\n{"function": {"name": "Read", "arguments": "{\\"path\\":\\"c.txt\\"}"}}\n```', tools2);
  assert.deepEqual(c.calls, [{ name: "Read", arguments: { path: "c.txt" } }]);
  // 不是已声明工具 / 参数不是对象 → 当普通代码块原样留着
  const d = parseToolBlocks('```json\n{"tool": "nope", "arguments": {}}\n```', tools2);
  assert.equal(d.calls.length, 0);
  assert.match(d.text, /```json/);
  const e = parseToolBlocks('```json\n{"tool": "Read", "arguments": [1]}\n```', tools2);
  assert.equal(e.calls.length, 0);
});

test("tool_prompt: bash 只教裸命令，不提 JSON、不提 timeout 参数", async () => {
  const { BASH_TOOL_PROMPT, PROTOCOL_CORRECTION } = await import("../src/tool_prompt.ts");
  assert.ok(BASH_TOOL_PROMPT.includes("代码块里写要执行的命令"), "教的是命令本身");
  assert.ok(!BASH_TOOL_PROMPT.includes("JSON"), "不许再教 JSON");
  assert.ok(!BASH_TOOL_PROMPT.includes("timeout"), "不许再提 timeout 参数");
  assert.ok(PROTOCOL_CORRECTION.includes("代码块里写要执行的命令"), "纠正里也是裸命令");
  assert.ok(!PROTOCOL_CORRECTION.includes("JSON"), "纠正里不许提 JSON");
});

test("parseToolBlocks: 正文在代码块前面照样算调用（正常写法「我先看看。+ 块」）", () => {
  const parsed = parseToolBlocks("我先看看目录。\n\n```bash\nls -la\n```", tools);
  assert.equal(parsed.calls.length, 1, "块前面的正文不影响");
  assert.equal(parsed.calls[0]!.arguments.command, "ls -la");
});
