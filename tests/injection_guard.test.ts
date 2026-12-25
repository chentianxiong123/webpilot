import assert from "node:assert/strict";
import test from "node:test";
import { detectInjection, isInjected } from "../src/injection_guard.ts";
import { buildPagePrompt } from "../src/server.ts";

test("detectInjection: 压缩摘要", () => {
  assert.equal(detectInjection("The conversation history before this point was compacted into the following summary:\n\n<summary>\nx</summary>"), "compaction");
});

test("detectInjection: 分支摘要", () => {
  assert.equal(detectInjection("The following is a summary of a branch that this conversation came back from:\n\n<summary>\nx</summary>"), "branch");
});

test("detectInjection: bash 执行输出", () => {
  assert.equal(detectInjection("Ran `ls`\n```\nfile\n```"), "bashExecution");
});

test("detectInjection: 普通用户文本 → null", () => {
  assert.equal(detectInjection("帮我写个文件"), null);
  assert.equal(isInjected("帮我写个文件"), false);
});

test("buildPagePrompt: 跳过注入消息，取最后一条真正的用户文本", () => {
  const prompt = buildPagePrompt([
    { role: "user", content: "帮我写个文件" },
    { role: "assistant", content: "好的" },
    { role: "user", content: "Ran `ls`\n```\nfile\n```" },
  ]);
  assert.equal(prompt, "帮我写个文件");
});

test("buildPagePrompt: 压缩摘要跳过", () => {
  const prompt = buildPagePrompt([
    { role: "user", content: "帮我写个文件" },
    { role: "user", content: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nx</summary>" },
  ]);
  assert.equal(prompt, "帮我写个文件");
});

test("buildPagePrompt: 分支摘要跳过", () => {
  const prompt = buildPagePrompt([
    { role: "user", content: "帮我写个文件" },
    { role: "user", content: "The following is a summary of a branch that this conversation came back from:\n\n<summary>\nx</summary>" },
  ]);
  assert.equal(prompt, "帮我写个文件");
});

test("buildPagePrompt: 全部是注入 → 空串", () => {
  const prompt = buildPagePrompt([
    { role: "user", content: "Ran `ls`\n```\nfile\n```" },
  ]);
  assert.equal(prompt, "");
});

test("buildPagePrompt: tool 结果不受注入防护影响（走回灌路径）", () => {
  const prompt = buildPagePrompt([
    { role: "user", content: "干活" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "Ran `x`\n```\ny\n```" },
  ]);
  assert.ok(prompt.includes("bash 的结果："));
});
