import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_CONTEXT, runTool, toolNames } from "../src/executor.ts";
import { ProtocolError, ToolError } from "../src/errors.ts";
import { parseActionText } from "../src/protocol.ts";
import { extractFencedBlocks, scanActions } from "../src/scanner.ts";

function action(tool = "bash", args: Record<string, unknown> = { command: "true" }): string {
  return JSON.stringify({ tool, args });
}

async function withTmp(fn: (dir: string, ctx: typeof DEFAULT_CONTEXT) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "webpilot-"));
  try {
    await fn(dir, { ...DEFAULT_CONTEXT, workdir: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("protocol: 合法单动作只接受 tool + args", () => {
  const parsed = parseActionText(action("read", { path: "a.txt" }));
  assert.deepEqual(parsed, { tool: "read", args: { path: "a.txt" } });
});

test("protocol: 未知字段、非法工具名、args 非对象、坏 JSON 全部拒绝", () => {
  assert.throws(() => parseActionText(JSON.stringify({ tool: "read", args: {}, kind: "action" })), ProtocolError);
  assert.throws(() => parseActionText(JSON.stringify({ tool: "Read", args: {} })), /非法工具名/);
  assert.throws(() => parseActionText(JSON.stringify({ tool: "read", args: [] })), /args/);
  assert.throws(() => parseActionText("{oops"), /JSON 解析失败/);
});

test("scanner: 扫显式/隐式动作块，普通块和结果块忽略", () => {
  const text = [
    "```json",
    JSON.stringify({ hello: "world" }),
    "```",
    "```webpilot",
    action(),
    "```",
    "```webpilot-result",
    "done",
    "```",
    "```",
    action("read", { path: "x" }),
    "```",
  ].join("\n");
  const report = scanActions(text);
  assert.equal(report.actions.length, 2);
  assert.deepEqual(report.actions.map((a) => a.tool), ["bash", "read"]);
  assert.equal(report.errors.length, 0);
});

test("scanner: 显式块坏 JSON 报错，普通块坏 JSON 忽略", () => {
  const report = scanActions("```webpilot\n{\n```\n\n```json\n{oops\n```\n");
  assert.equal(report.errors.length, 1);
  assert.equal(report.actions.length, 0);
});

test("scanner: extractFencedBlocks 归一化语言标记", () => {
  const blocks = extractFencedBlocks("```language-webpilot\nx\n```\n");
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

test("executor: edit 精确替换、唯一性、重叠、缺失全部拒绝", async () => {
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

test("executor: 路径越界、未知工具明确拒绝；工具集只有 4 个", async () => {
  await withTmp(async (_dir, ctx) => {
    await assert.rejects(() => runTool("read", { path: "../etc/passwd" }, ctx), /越出工作目录/);
    await assert.rejects(() => runTool("nope.run", {}, ctx), ToolError);
    await assert.rejects(() => runTool("ls", { path: "." }, ctx), /未知工具/);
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
