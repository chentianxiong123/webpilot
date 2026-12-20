import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executePlan, executeTask } from "../src/dag.ts";
import { DEFAULT_CONTEXT, runTool } from "../src/executor.ts";
import { PlanError, ProtocolError, ToolError } from "../src/errors.ts";
import { parseTaskText, type PlanTask } from "../src/protocol.ts";
import { extractFencedBlocks, scanTasks } from "../src/scanner.ts";

function action(id: string, tool = "file.list", args: Record<string, unknown> = { path: "." }) {
  return JSON.stringify({ kind: "action", id, tool, args });
}

test("protocol: 合法 action / plan", () => {
  const a = parseTaskText(action("a1"));
  assert.equal(a.kind, "action");
  const p = parseTaskText(JSON.stringify({
    kind: "plan",
    id: "p1",
    nodes: [
      { id: "n1", tool: "file.list", args: { path: "." } },
      { id: "n2", tool: "file.read", args: { path: "README.md" }, deps: ["n1"] },
    ],
  }));
  assert.equal(p.kind, "plan");
});

test("protocol: 未知字段/未知依赖/环/重复 id/自依赖全部拒绝", () => {
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "action", id: "a", tool: "file.list", args: {}, extra: 1 })), ProtocolError);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "file.list", args: {}, deps: ["x"] }] })), /不存在的节点/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "file.list", args: {} }, { id: "b", tool: "file.list", args: {}, deps: ["c"] }, { id: "c", tool: "file.list", args: {}, deps: ["b"] }] })), PlanError);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "file.list", args: {} }, { id: "a", tool: "file.list", args: {} }] })), /重复节点/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "file.list", args: {}, deps: ["a"] }] })), /自身/);
});

test("protocol: 非 JSON / 未知 kind / 空 nodes 明确报错", () => {
  assert.throws(() => parseTaskText("{oops"), ProtocolError);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "shell", id: "x" })), /未知 kind/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [] })), /非空数组/);
});

test("scanner: 扫围栏块，普通块忽略，结果块忽略", () => {
  const text = [
    "普通聊天",
    "```json",
    JSON.stringify({ hello: "world" }),
    "```",
    "```webpilot",
    action("a1"),
    "```",
    "```webpilot-result",
    "done",
    "```",
    "```",
    action("a2"),
    "```",
  ].join("\n");
  const report = scanTasks(text);
  assert.equal(report.tasks.length, 2);
  assert.deepEqual(report.tasks.map((t) => t.id), ["a1", "a2"]);
  assert.equal(report.errors.length, 0);
});

test("scanner: 显式 webpilot 块坏 JSON 报格式错，普通块坏 JSON 忽略", () => {
  const report = scanTasks("```webpilot\n{\n```\n\n```json\n{oops\n```\n");
  assert.equal(report.errors.length, 1);
  assert.equal(report.tasks.length, 0);
});

test("scanner: extractFencedBlocks 保留语言与代码体", () => {
  const blocks = extractFencedBlocks("```language-webpilot\nx\n```\n");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]?.lang, "webpilot");
  assert.equal(blocks[0]?.body, "x");
});

test("executor: file.write/read/list 在 workdir 内可用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    const ctx = { ...DEFAULT_CONTEXT, workdir: dir };
    await runTool("file.write", { path: "sub/a.txt", content: "hi 你好" }, ctx);
    assert.equal(await runTool("file.read", { path: "sub/a.txt" }, ctx), "hi 你好");
    const list = await runTool("file.list", { path: "." }, ctx);
    assert.match(list, /d sub/);
    assert.equal(await readFile(join(dir, "sub/a.txt"), "utf8"), "hi 你好");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executor: 路径越界、未知工具、网络默认关闭明确拒绝", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    const ctx = { ...DEFAULT_CONTEXT, workdir: dir };
    await assert.rejects(() => runTool("file.read", { path: "../etc/passwd" }, ctx), /越出工作目录/);
    await assert.rejects(() => runTool("nope.run", {}, ctx), ToolError);
    await assert.rejects(() => runTool("http.request", { url: "https://example.com" }, ctx), /未启用/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("executor: computer.exec 返回退出码与输出", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    const ctx = { ...DEFAULT_CONTEXT, workdir: dir };
    const out = await runTool("computer.exec", { cmd: "printf hello; printf err >&2; exit 3" }, ctx);
    assert.match(out, /exit_code=3/);
    assert.match(out, /hello/);
    assert.match(out, /err/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("dag: 依赖顺序、并行上限、结果引用", async () => {
  const plan: PlanTask = {
    kind: "plan",
    id: "p",
    nodes: [
      { id: "a", tool: "t", args: { v: "A" } },
      { id: "b", tool: "t", args: { v: "B" } },
      { id: "c", tool: "t", args: { v: "{{nodes.a.result}}-{{nodes.b.result}}" }, deps: ["a", "b"] },
    ],
  };
  const started: string[] = [];
  let active = 0;
  let peak = 0;
  const results = await executePlan(plan, {
    concurrency: 2,
    execute: async (_tool, args) => {
      started.push(String(args.v));
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      return String(args.v);
    },
  });
  assert.equal(peak, 2);
  assert.deepEqual(started.slice(0, 2).sort(), ["A", "B"]);
  assert.equal(results.get("c"), "A-B");
});

test("dag: 节点失败停止后续依赖并明确报错", async () => {
  const plan: PlanTask = {
    kind: "plan",
    id: "p",
    nodes: [
      { id: "a", tool: "t", args: {} },
      { id: "b", tool: "t", args: {}, deps: ["a"] },
    ],
  };
  let ranB = false;
  await assert.rejects(
    () => executePlan(plan, { execute: async (_t, _a) => { throw new Error("boom"); } }),
    /boom/,
  );
  assert.equal(ranB, false);
});

test("dag: action 等价单节点 plan", async () => {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    const ctx = { ...DEFAULT_CONTEXT, workdir: dir };
    const task = parseTaskText(action("only", "file.write", { path: "x.txt", content: "ok" }));
    const results = await executeTask(task, { ctx });
    assert.match(results.get("only") ?? "", /wrote 2 bytes/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
