import assert from "node:assert/strict";
import test from "node:test";
import { executeToolCalls, assertToolResultsComplete, orderToolMessages, resultsToToolMessages } from "../src/tool_calls.ts";
import { buildOpenAiToolCall } from "../src/tool_format.ts";

const mk = (id: string, name: string, args: Record<string, unknown> = {}) => buildOpenAiToolCall({ name, arguments: args }, id);

for (let i = 0; i < 20; i += 1) {
  test(`execute 单工具顺序结果 ${i}`, async () => {
    const calls = [mk(`c${i}`, "Bash", { command: `echo ${i}` })];
    const results = await executeToolCalls(calls, async (name, args) => `${name}:${args.command}`);
    assert.deepEqual(results.map((r) => r.tool_call_id), [`c${i}`]);
    assert.equal(results[0]!.content, `Bash:echo ${i}`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`execute read 批量并行 ${i}`, async () => {
    const calls = [mk(`a${i}`, "read", { path: `a${i}` }), mk(`b${i}`, "read", { path: `b${i}` })];
    let active = 0;
    let peak = 0;
    const results = await executeToolCalls(calls, async (_name, args) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 2));
      active -= 1;
      return String(args.path);
    });
    assert.equal(peak, 2);
    assert.equal(results[0]!.content, `a${i}`);
    assert.equal(results[1]!.content, `b${i}`);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`execute 有副作用工具串行 ${i}`, async () => {
    const calls = [mk(`a${i}`, "Bash", { command: "1" }), mk(`b${i}`, "write", { path: "x", content: "v" })];
    const order: string[] = [];
    await executeToolCalls(calls, async (name) => {
      order.push(name);
      await new Promise((r) => setTimeout(r, 2));
      return name;
    });
    assert.deepEqual(order, ["Bash", "write"]);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`execute 失败保留错误结果 ${i}`, async () => {
    const calls = [mk(`c${i}`, "Bash", { command: "bad" })];
    const results = await executeToolCalls(calls, async () => { throw new Error(`boom${i}`); });
    assert.equal(results[0]!.is_error, true);
    assert.match(results[0]!.content, new RegExp(`boom${i}`));
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`assertToolResultsComplete 完整 ${i}`, () => {
    const calls = [mk(`c${i}`, "Bash", { command: "x" })];
    assert.doesNotThrow(() => assertToolResultsComplete(calls, resultsToToolMessages([
      { tool_call_id: `c${i}`, name: "Bash", content: "ok", is_error: false },
    ])));
  });
}

for (let i = 0; i < 10; i += 1) {
  test(`assertToolResultsComplete 缺结果/重复/未知/缺 id ${i}`, () => {
    const calls = [mk(`c${i}`, "Bash", { command: "x" })];
    assert.throws(() => assertToolResultsComplete(calls, []), /缺少 tool 结果/);
    assert.throws(() => assertToolResultsComplete(calls, [
      { role: "tool", tool_call_id: `c${i}`, content: "a" },
      { role: "tool", tool_call_id: `c${i}`, content: "b" },
    ]), /重复/);
    assert.throws(() => assertToolResultsComplete(calls, [{ role: "tool", tool_call_id: "nope", content: "x" }]), /未找到/);
    assert.throws(() => assertToolResultsComplete(calls, [{ role: "tool", content: "x" }]), /缺少 tool_call_id/);
  });
}

for (let i = 0; i < 20; i += 1) {
  test(`orderToolMessages 按 calls 顺序 ${i}`, () => {
    const calls = [mk(`a${i}`, "read", { path: "a" }), mk(`b${i}`, "read", { path: "b" })];
    const messages = [
      { role: "tool" as const, tool_call_id: `b${i}`, content: "B" },
      { role: "tool" as const, tool_call_id: `a${i}`, content: "A" },
    ];
    assert.deepEqual(orderToolMessages(calls, messages).map((m) => m.content), ["A", "B"]);
  });
}
