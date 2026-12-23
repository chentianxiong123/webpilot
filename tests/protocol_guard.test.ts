import assert from "node:assert/strict";
import test from "node:test";
import { findForeignToolCall } from "../src/protocol_guard.ts";

test("认得出模型自己发明的工具调用语法", () => {
  const cases: Array<[string, string]> = [
    ['好的<tool_call>{"name":"bash"}</tool_call>', "<tool_call> / </tool_call>"],
    ['{"tool_calls":[{"function":{"name":"bash"}}]}', '"tool_calls": [...]'],
    ["<function_call>bash</function_call>", "<function_call> / </function_call>"],
    ["<tool_use><name>bash</name></tool_use>", "<tool_use> / </tool_use>"],
    ["<|tool_call|>bash<|/tool_call|>", "<|tool_call|>"],
    ["<function=bash>ls</function>", "<function=...>"],
  ];
  for (const [text, expected] of cases) {
    assert.equal(findForeignToolCall(text), expected, `没认出: ${text}`);
  }
});

test("正常回答和我们的协议不会被误判", () => {
  assert.equal(findForeignToolCall(""), null);
  assert.equal(findForeignToolCall("就是一句普通回答"), null);
  assert.equal(findForeignToolCall('```bash\n{"command": "ls"}\n```'), null);
  assert.equal(findForeignToolCall("调用 bash 的方式是写一个 markdown 代码块"), null);
  assert.equal(findForeignToolCall('{"name":"bash","arguments":{}}'), null, "裸 JSON 不算（可能是正文里的数据）");
});
