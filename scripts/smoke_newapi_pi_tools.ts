/**
 * 手动真机冒烟：用 **pi 的四个工具原样 schema** 驱动网页模型，检查工具调用参数是否可用。
 * 重点在参数形态：edit 的 edits 是 array of {oldText,newText}，read 有 offset/limit 数字，
 * write 的 content 是多行文本。运行：npm run smoke:newapi:pi
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { loadPlatformConfigFile } from "../src/config.ts";
import { OpenAiServer } from "../src/server.ts";
import { TargetSupervisor } from "../src/targets.ts";
import type { ToolDefinition } from "../src/tool_format.ts";
import { ensureBrowser, ensurePlayground, selectModel, NEWAPI_CDP } from "./newapi_page.ts";

const run = promisify(execFile);
const MODEL = process.env.NEWAPI_MODEL ?? "agnes/agnes-3.0-flash";

/** pi 默认四个工具，参数 schema 与 pi 一致（含 edit 的嵌套数组）。 */
const PI_TOOLS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read",
      description: "读取文件内容（支持 offset/limit 分段读取）",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件绝对路径" },
          offset: { type: "integer", description: "起始行号（1-based）" },
          limit: { type: "integer", description: "读取行数" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "执行 shell 命令并返回 stdout/stderr",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "要执行的命令" },
          timeout: { type: "integer", description: "超时毫秒" },
        },
        required: ["command"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "按精确文本替换编辑文件（edits 是数组，每项含 oldText/newText）",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件绝对路径" },
          edits: {
            type: "array",
            description: "替换列表，每项 {oldText, newText}",
            items: {
              type: "object",
              properties: { oldText: { type: "string" }, newText: { type: "string" } },
              required: ["oldText", "newText"],
            },
          },
        },
        required: ["path", "edits"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "写入文件（整体覆盖，content 可多行）",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件绝对路径" },
          content: { type: "string", description: "完整文件内容" },
        },
        required: ["path", "content"],
      },
    },
  },
];

const workDir = await mkdtemp(join(tmpdir(), "webpilot-pi-tools-"));
const DEMO = join(workDir, "demo.txt");
await writeFile(DEMO, "alpha\nfoo line\nomega\n", "utf8");

const stateDir = await mkdtemp(join(tmpdir(), "webpilot-pi-state-"));
const platform = await loadPlatformConfigFile("platform.newapi.json");
let server: OpenAiServer | null = null;
let api = "";
let supervisor: TargetSupervisor | null = null;

const results: Array<{ name: string; ok: boolean; detail: string }> = [];

async function execTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === "bash") {
    const { stdout, stderr } = await run("bash", ["-lc", String(args.command ?? "")], { timeout: 20_000 });
    return `${stdout}${stderr}`.trim() || "(无输出)";
  }
  if (name === "read") {
    const text = await readFile(String(args.path), "utf8");
    const offset = Number(args.offset ?? 1);
    const limit = args.limit === undefined ? undefined : Number(args.limit);
    const lines = text.split("\n");
    return (limit === undefined ? lines.slice(offset - 1) : lines.slice(offset - 1, offset - 1 + limit)).join("\n");
  }
  if (name === "write") {
    await writeFile(String(args.path), String(args.content), "utf8");
    return `已写入 ${args.path}`;
  }
  if (name === "edit") {
    const file = String(args.path);
    let text = await readFile(file, "utf8");
    const edits = (args.edits ?? []) as Array<{ oldText: string; newText: string }>;
    for (const item of edits) text = text.replace(item.oldText, item.newText);
    await writeFile(file, text, "utf8");
    return `已替换 ${edits.length} 处`;
  }
  return `未知工具 ${name}`;
}

async function post(body: unknown): Promise<{ status: number; json: any }> {
  const response = await fetch(`${api}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

async function reset(page: any): Promise<void> {
  const answers = () => page.evaluate(() => document.querySelectorAll(".is-assistant").length);
  if ((await answers()) === 0) return;
  const dialog = page.locator('[role="alertdialog"]');
  const confirm = dialog.locator("button").filter({ hasText: /^清空$/ }).last();
  if ((await dialog.count()) === 0) {
    await page.locator('button[aria-label="清空聊天历史"]').last().click({ timeout: 15_000 });
    await dialog.waitFor({ state: "visible", timeout: 10_000 });
  }
  await confirm.click({ timeout: 10_000 });
  for (let i = 0; i < 24; i += 1) {
    if ((await answers()) === 0) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("清空会话失败");
}

async function scenario(name: string, page: any, userText: string, check: (args: Record<string, unknown>, all: any[]) => Promise<string>): Promise<void> {
  console.log(`\n=== ${name}`);
  try {
    await reset(page);
    await supervisor!.reconcile();
    const messages: any[] = [{ role: "user", content: userText }];
    const allCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
    let checked = false;
    let detail = "";
    let lastError = "";
    let final = "";
    for (let round = 0; round < 6; round += 1) {
      const turn = await post({ model: platform.key, tools: PI_TOOLS, messages });
      assert.equal(turn.status, 200, JSON.stringify(turn.json));
      const message = turn.json.choices[0].message;
      const calls = message.tool_calls ?? [];
      console.log(`  轮${round + 1} finish=${turn.json.choices[0].finish_reason} tool_calls=${JSON.stringify(calls.map((c: any) => ({ name: c.function.name, arguments: JSON.parse(c.function.arguments) })))}`);
      if (!calls.length) {
        if (!checked) {
          console.log(`  content=${JSON.stringify(message.content)}`);
          throw new Error(lastError || "没有 tool_calls");
        }
        assert.equal(turn.json.choices[0].finish_reason, "stop", "最后一轮没有收敛到最终文本");
        final = String(message.content ?? "");
        break;
      }
      const parsed = calls.map((c: any) => ({ id: c.id, name: c.function.name, args: JSON.parse(c.function.arguments) as Record<string, unknown> }));
      allCalls.push(...parsed);
      if (!checked) {
        try {
          detail = await check(parsed[0]!.args, allCalls);
          checked = true;
        } catch (error) {
          lastError = (error as Error).message;
        }
      }
      messages.push(message);
      for (const call of parsed) {
        messages.push({ role: "tool", tool_call_id: call.id, content: await execTool(call.name, call.args) });
      }
    }
    if (!checked) throw new Error(lastError || "没有出现期望的 tool_calls");
    console.log(`  最终=${JSON.stringify(final.slice(0, 80))}`);
    results.push({ name, ok: true, detail });
  } catch (error) {
    results.push({ name, ok: false, detail: (error as Error).message });
    console.log(`  ✖ ${(error as Error).message}`);
  }
}

try {
  const handle = await ensureBrowser();
  const page = handle.page;
  await ensurePlayground(page);
  await selectModel(page, MODEL);
  supervisor = new TargetSupervisor({ cdpUrl: NEWAPI_CDP, platforms: [platform], stateDir, pollIntervalMs: 60_000 });
  await supervisor.start();
  server = new OpenAiServer({
    backend: { models: () => [platform.key], ask: (model, text) => supervisor!.chat(model, text) },
    port: 0,
  });
  api = await server.listen();
  console.log("API:", api, "MODEL:", MODEL);

  await scenario("read（含 offset/limit 数字参数）", page, `用 read 工具读取 ${DEMO} 的第 2 行到第 3 行（offset=2, limit=2）。`, async (args) => {
    assert.equal(args.path, DEMO, `path 不对: ${args.path}`);
    assert.equal(typeof args.offset, "number", `offset 应为数字，实际 ${typeof args.offset}`);
    assert.equal(typeof args.limit, "number", `limit 应为数字，实际 ${typeof args.limit}`);
    return `path/offset/limit 类型正确`;
  });

  await scenario("bash（含 timeout 数字参数）", page, `用 bash 工具执行 uname -s，timeout 用 5000。`, async (args) => {
    assert.equal(args.command, "uname -s", `command 不对: ${args.command}`);
    if (args.timeout !== undefined) assert.equal(typeof args.timeout, "number", "timeout 应为数字");
    return `command 正确，timeout=${String(args.timeout)}`;
  });

  await scenario("write（多行 content）", page, `用 write 工具把 "line1\\nline2" 写进 ${join(workDir, "w.txt")}。`, async (args) => {
    assert.equal(args.path, join(workDir, "w.txt"));
    const content = String(args.content ?? "");
    assert.ok(content.includes("\n"), `content 应是真实换行，实际 ${JSON.stringify(content)}`);
    return `content 多行正确 ${JSON.stringify(content)}`;
  });

  await scenario("edit（edits 是 array of {oldText,newText}）", page, `用 edit 工具把 ${DEMO} 里的 "foo" 替换成 "bar"。`, async (args) => {
    assert.equal(args.path, DEMO);
    assert.ok(Array.isArray(args.edits), `edits 必须是数组，实际 ${typeof args.edits}`);
    assert.equal(args.edits.length, 1);
    assert.equal(args.edits[0].oldText, "foo", `oldText 不对: ${JSON.stringify(args.edits[0])}`);
    assert.equal(args.edits[0].newText, "bar", `newText 不对: ${JSON.stringify(args.edits[0])}`);
    return `edits=[{oldText:foo,newText:bar}]`;
  });

  await scenario("write JSON 内容（引号保真）", page, `用 write 工具把 {"a":1} 写进 ${join(workDir, "j.json")}，内容必须逐字一致。`, async (args) => {
    const content = String(args.content ?? "");
    assert.equal(content, '{"a":1}', `content 引号被改写: ${JSON.stringify(content)}`);
    return `content=${JSON.stringify(content)}`;
  });

  await scenario("read+bash 一次两个工具（pi 多工具块）", page, `先用 read 读 ${DEMO}，再用 bash 执行 uname -s。`, async (_args, all) => {
    assert.equal(all.length, 2, `应有 2 个工具调用，实际 ${all.length}`);
    const names = all.map((c) => c.name).sort();
    assert.deepEqual(names, ["bash", "read"], `工具名不对: ${names}`);
    return `两个调用 ${JSON.stringify(names)}`;
  });
} finally {
  await server?.close().catch(() => undefined);
  await supervisor?.stop().catch(() => undefined);
  await rm(workDir, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
  console.log("\n==== 汇总 ====");
  for (const item of results) console.log(`${item.ok ? "PASS" : "FAIL"}  ${item.name} — ${item.detail}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  process.exit(failed > 0 ? 1 : 0);
}
