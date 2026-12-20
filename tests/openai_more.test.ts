import assert from "node:assert/strict";
import test from "node:test";
import {
  assistantToolCallsMessage,
  contentToString,
  lastToolMessages,
  lastUserText,
  makeChatCompletion,
  makeOpenAiError,
  streamCompletionEvents,
  toolResultMessage,
  toSseEvent,
  type ChatMessage,
} from "../src/openai.ts";
import { buildOpenAiToolCall } from "../src/tool_format.ts";

const call = (id: string, name = "Bash", args = "{}") => ({ id, type: "function" as const, function: { name, arguments: args } });

for (let i = 0; i < 40; i += 1) {
  test(`contentToString 文本拼接 ${i}`, () => {
    assert.equal(contentToString([{ type: "text", text: `a${i}` }, { type: "text", text: "b" }]), `a${i}\nb`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`contentToString 忽略图片/空值 ${i}`, () => {
    assert.equal(contentToString([{ type: "image_url", image_url: { url: "data:x" } }]), "");
    assert.equal(contentToString(null), "");
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`lastUserText 取最后一条 user ${i}`, () => {
    const messages: ChatMessage[] = [
      { role: "user", content: `old${i}` },
      { role: "assistant", content: "a" },
      { role: "user", content: [{ type: "text", text: `new${i}` }] },
      { role: "tool", tool_call_id: "c", content: "r" },
    ];
    assert.equal(lastUserText(messages), `new${i}`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`lastToolMessages 只取末尾连续 tool ${i}`, () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "u" },
      toolResultMessage(`c${i}`, "r1"),
      toolResultMessage(`d${i}`, "r2"),
    ];
    assert.equal(lastToolMessages(messages).length, 2);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`assistantToolCallsMessage content 默认 null ${i}`, () => {
    const message = assistantToolCallsMessage([call(`c${i}`)]);
    assert.equal(message.content, null);
    assert.equal(message.role, "assistant");
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`makeChatCompletion 无 tool_calls 时 stop ${i}`, () => {
    const response = makeChatCompletion("m", { role: "assistant", content: `x${i}` });
    assert.equal(response.choices[0]!.finish_reason, "stop");
    assert.equal(response.choices[0]!.message.content, `x${i}`);
  });
}

for (let i = 0; i < 30; i += 1) {
  test(`streamCompletionEvents 文本流 ${i}`, () => {
    const response = makeChatCompletion("m", { role: "assistant", content: `hello${i}` });
    const events = streamCompletionEvents(response);
    assert.equal(events[0]!.choices[0]!.delta.role, "assistant");
    assert.equal(events.at(-1)!.choices[0]!.finish_reason, "stop");
    assert.match(toSseEvent(events[1]!), /hello/);
  });
}

for (let i = 0; i < 30; i += 1) {
  test(`streamCompletionEvents tool_calls 增量 ${i}`, () => {
    const toolCall = buildOpenAiToolCall({ name: "Bash", arguments: { command: `echo ${i}` } }, `c${i}`);
    const response = makeChatCompletion("m", assistantToolCallsMessage([toolCall]));
    const events = streamCompletionEvents(response);
    const argsChunks = events.flatMap((e) => e.choices[0]!.delta.tool_calls ?? []).filter((c) => c.function?.arguments);
    assert.equal(argsChunks.length, 1);
    assert.match(argsChunks[0]!.function!.arguments!, new RegExp(`echo ${i}`));
    assert.equal(events.at(-1)!.choices[0]!.finish_reason, "tool_calls");
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`stream includeUsage 带 usage ${i}`, () => {
    const response = makeChatCompletion("m", { role: "assistant", content: "x" }, "stop", {
      prompt_tokens: i, completion_tokens: 1, total_tokens: i + 1,
    });
    const events = streamCompletionEvents(response, true);
    assert.deepEqual(events.at(-1)!.usage, { prompt_tokens: i, completion_tokens: 1, total_tokens: i + 1 });
  });
}

for (let i = 0; i < 10; i += 1) {
  test(`toSseEvent 格式 ${i}`, () => {
    assert.equal(toSseEvent("[DONE]"), "data: [DONE]\n\n");
    const chunk = { id: "x", object: "chat.completion.chunk" as const, created: i, model: "m", choices: [] };
    assert.match(toSseEvent(chunk), /^data: \{.*\}\n\n$/);
  });
}

for (let i = 0; i < 10; i += 1) {
  test(`makeOpenAiError 结构 ${i}`, () => {
    const error = makeOpenAiError(`bad ${i}`);
    assert.equal(error.error.message, `bad ${i}`);
    assert.equal(error.error.type, "invalid_request_error");
    assert.equal(error.error.code, null);
  });
}
