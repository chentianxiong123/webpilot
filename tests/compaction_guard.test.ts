import assert from "node:assert/strict";
import test from "node:test";
import { isSummaryRequest } from "../src/compaction_guard.ts";

const sys = "You are a context summarization assistant. Summarize the conversation.";

function body(text: string, system = sys): Array<{ role: "system" | "user"; content: string }> {
  return [
    { role: "system", content: system },
    { role: "user", content: text },
  ];
}

test("compaction: 三种压缩请求都认出来（措辞照 pi 源码）", () => {
  assert.equal(isSummaryRequest(body("Here is the conversation to summarize:\n\nuser: 你好")), true);
  assert.equal(isSummaryRequest(body("The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.")), true);
  assert.equal(isSummaryRequest(body("The messages above are earlier context from an ongoing conversation. Later messages are stored separately.")), true);
});

test("compaction: 普通对话不误判", () => {
  assert.equal(isSummaryRequest([{ role: "user", content: "你好" }]), false);
  assert.equal(isSummaryRequest(body("帮我总结一下这段话：今天天气不错")), false, "有摘要系统提示词但没压缩指令 → 不算");
  assert.equal(isSummaryRequest(body("Here is the conversation to summarize", "你是助手")), false, "没有压缩系统提示词 → 不算");
});
