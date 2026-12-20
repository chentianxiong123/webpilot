import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executePlan, executeTask } from "../src/dag.ts";
import { DEFAULT_CONTEXT, runTool, toolNames } from "../src/executor.ts";
import { PlanError, ProtocolError, ToolError } from "../src/errors.ts";
import { parseTaskText, type PlanTask } from "../src/protocol.ts";
import { extractFencedBlocks, scanTasks } from "../src/scanner.ts";

function action(id: string, tool = "bash", args: Record<string, unknown> = { command: "true" }): string {
  return JSON.stringify({ kind: "action", id, tool, args });
}

async function withTmp(fn: (dir: string, ctx: typeof DEFAULT_CONTEXT) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    await fn(dir, { ...DEFAULT_CONTEXT, workdir: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("protocol: 合法 action / plan", () => {
  assert.equal(parseTaskText(action("a1")).kind, "action");
  const p = parseTaskText(JSON.stringify({
    kind: "plan",
    id: "p1",
    nodes: [
      { id: "n1", tool: "bash", args: { command: "true" } },
      { id: "n2", tool: "read", args: { path: "README.md" }, deps: ["n1"] },
    ],
  }));
  assert.equal(p.kind, "plan");
});

test("protocol: 未知字段/未知依赖/环/重复 id/自依赖全部拒绝", () => {
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "action", id: "a", tool: "bash", args: {}, extra: 1 })), ProtocolError);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "bash", args: {}, deps: ["x"] }] })), /不存在的节点/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "bash", args: {} }, { id: "b", tool: "bash", args: {}, deps: ["c"] }, { id: "c", tool: "bash", args: {}, deps: ["b"] }] })), PlanError);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "bash", args: {} }, { id: "a", tool: "bash", args: {} }] })), /重复节点/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [{ id: "a", tool: "bash", args: {}, deps: ["a"] }] })), /自身/);
});

test("protocol: 非 JSON / 未知 kind / 空 nodes / args 非对象明确报错", () => {
  assert.throws(() => parseTaskText("{oops"), ProtocolError);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "shell", id: "x" })), /未知 kind/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "plan", id: "p", nodes: [] })), /非空数组/);
  assert.throws(() => parseTaskText(JSON.stringify({ kind: "action", id: "a", tool: "bash", args: [] })), /args/);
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

test("executor: write/read 在 workdir 内可用", async () => {
  await withTmp(async (dir, ctx) => {
    await runTool("write", { path: "sub/a.txt", content: "hi 你好" }, ctx);
    assert.equal(await runTool("read", { path: "sub/a.txt" }, ctx), "hi 你好");
    assert.equal(await readFile(join(dir, "sub/a.txt"), "utf8"), "hi 你好");
  });
});

test("executor: read 行范围与 offset 越界", async () => {
  await withTmp(async (_dir, ctx) => {
    await runTool("write", { path: "n.txt", content: "1\n2\n3\n4" }, ctx);
    assert.equal(await runTool("read", { path: "n.txt", offset: 2, limit: 2 }, ctx), "2\n3\n\n[显示第 2-3 行，共 4 行；用 offset 继续读取]");
    await assert.rejects(() => runTool("read", { path: "n.txt", offset: 99 }, ctx), /超出文件行数/);
  });
});

test("executor: edit 精确替换、多块、唯一性、重叠、缺失全部拒绝", async () => {
  await withTmp(async (_dir, ctx) => {
    await runTool("write", { path: "a.txt", content: "alpha\nbeta\ngamma" }, ctx);
    const out = await runTool("edit", {
      path: "a.txt",
      edits: [{ oldText: "beta", newText: "BETA" }, { oldText: "gamma", newText: "G" }],
    }, ctx);
    assert.match(out, /Successfully replaced 2 block/);
    assert.equal(await runTool("read", { path: "a.txt" }, ctx), "alpha\nBETA\nG");
    await assert.rejects(() => runTool("edit", { path: "a.txt", edits: [{ oldText: "missing", newText: "x" }] }, ctx), /不存在/);
    await runTool("write", { path: "dup.txt", content: "x x" }, ctx);
    await assert.rejects(() => runTool("edit", { path: "dup.txt", edits: [{ oldText: "x", newText: "y" }] }, ctx), /不唯一/);
    await assert.rejects(() => runTool("edit", {
      path: "a.txt",
      edits: [{ oldText: "alpha", newText: "A" }, { oldText: "lpha", newText: "B" }],
    }, ctx), /重叠/);
  });
});

test("executor: 路径越界、未知工具明确拒绝；旧工具名不再存在", async () => {
  await withTmp(async (_dir, ctx) => {
    await assert.rejects(() => runTool("read", { path: "../etc/passwd" }, ctx), /越出工作目录/);
    await assert.rejects(() => runTool("nope.run", {}, ctx), ToolError);
    await assert.rejects(() => runTool("computer.exec", { cmd: "true" }, ctx), /未知工具/);
    await assert.rejects(() => runTool("file.read", { path: "x" }, ctx), /未知工具/);
    await assert.rejects(() => runTool("grep", { pattern: "x" }, ctx), /未知工具/);
    assert.deepEqual(toolNames(), ["bash", "edit", "read", "write"]);
  });
});

test("executor: bash 返回退出码与输出，支持超时", async () => {
  await withTmp(async (_dir, ctx) => {
    const out = await runTool("bash", { command: "printf hello; printf err >&2; exit 3" }, ctx);
    assert.match(out, /Command exited with code 3/);
    assert.match(out, /hello/);
    assert.match(out, /err/);
    const timed = await runTool("bash", { command: "sleep 3", timeout: 1 }, ctx);
    assert.match(timed, /Command timed out after 1 seconds/);
  });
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
  await assert.rejects(
    () => executePlan(plan, { execute: async () => { throw new Error("boom"); } }),
    /boom/,
  );
});

test("dag: action 等价单节点 plan", async () => {
  await withTmp(async (_dir, ctx) => {
    const task = parseTaskText(action("only", "write", { path: "x.txt", content: "ok" }));
    const results = await executeTask(task, { ctx });
    assert.match(results.get("only") ?? "", /Successfully wrote/);
  });
});
