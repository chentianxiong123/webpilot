/** 压力测试：复杂爱心项目多轮工具循环。用完删。 */
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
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
const TASK = process.env.TASK ?? "在当前目录完成一个小项目：1) 写 heart.py，用数学公式 (x^2+y^2-1)^3 - x^2*y^3 <= 0 在终端用字符画出一个大一点的爱心（横向 60 列左右）；2) 写 test_heart.py，用 unittest 测试 heart.py 能生成非空且包含心形字符的输出；3) 运行 python3 -m unittest 并确保测试通过；4) 最后运行心形程序并告诉我结果。";
const MAX_ROUNDS = Number(process.env.MAX_ROUNDS ?? 10);

const PI_TOOLS: ToolDefinition[] = [
  { type: "function", function: { name: "read", parameters: { type: "object", properties: { path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, required: ["path"] } } },
  { type: "function", function: { name: "bash", parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } }, required: ["command"] } } },
  { type: "function", function: { name: "edit", parameters: { type: "object", properties: { path: { type: "string" }, edits: { type: "array", items: { type: "object", properties: { oldText: { type: "string" }, newText: { type: "string" } } } } }, required: ["path", "edits"] } } },
  { type: "function", function: { name: "write", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
];

const workDir = await mkdtemp(join(tmpdir(), "webpilot-heart-"));
const stateDir = await mkdtemp(join(tmpdir(), "webpilot-heart-state-"));
const platform = await loadPlatformConfigFile("platform.newapi.json");
let server: OpenAiServer | null = null;
let supervisor: TargetSupervisor | null = null;

async function execTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === "bash") {
    try {
      const { stdout, stderr } = await run("bash", ["-lc", String(args.command ?? "")], { cwd: workDir, timeout: Number(args.timeout ?? 30) * 1000, maxBuffer: 1024 * 1024 });
      return `${stdout}${stderr}`.trim() || "(无输出，退出码 0)";
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number; message?: string };
      return `exit=${e.code ?? "?"} ${(e.stdout ?? "")}${(e.stderr ?? "")}`.trim() || String(e.message ?? e);
    }
  }
  if (name === "write") {
    const file = String(args.path);
    await writeFile(file.startsWith("/") ? file : join(workDir, file), String(args.content ?? ""), "utf8");
    return `已写入 ${args.path}`;
  }
  if (name === "read") {
    try {
      const file = String(args.path);
      const text = await readFile(file.startsWith("/") ? file : join(workDir, file), "utf8");
      const lines = text.split("\n");
      const offset = Number(args.offset ?? 1);
      const limit = args.limit === undefined ? lines.length : Number(args.limit);
      return lines.slice(offset - 1, offset - 1 + limit).join("\n");
    } catch (error) { return `读取失败: ${(error as Error).message}`; }
  }
  if (name === "edit") {
    const file = String(args.path);
    const full = file.startsWith("/") ? file : join(workDir, file);
    let text = await readFile(full, "utf8");
    for (const item of (args.edits ?? []) as Array<{ oldText: string; newText: string }>) text = text.replace(item.oldText, item.newText);
    await writeFile(full, text, "utf8");
    return `已替换`;
  }
  return `未知工具 ${name}`;
}

try {
  const handle = await ensureBrowser();
  const page = handle.page;
  await ensurePlayground(page);
  await selectModel(page, MODEL);
  const answers = () => page.evaluate(() => document.querySelectorAll(".is-assistant").length);
  if ((await answers()) > 0) {
    const dialog = page.locator('[role="alertdialog"]');
    if ((await dialog.count()) === 0) {
      await page.locator('button[aria-label="清空聊天历史"]').last().click({ timeout: 15000 });
      await dialog.waitFor({ state: "visible", timeout: 10000 });
    }
    await dialog.locator("button").filter({ hasText: /^清空$/ }).last().click({ timeout: 10000 });
    for (let i = 0; i < 24; i += 1) { if ((await answers()) === 0) break; await new Promise((r) => setTimeout(r, 500)); }
  }
  supervisor = new TargetSupervisor({ cdpUrl: NEWAPI_CDP, platforms: [platform], stateDir, pollIntervalMs: 60000 });
  await supervisor.start();
  server = new OpenAiServer({ backend: { models: () => [platform.key], ask: (m, t) => supervisor!.chat(m, t) }, port: 0 });
  const api = await server.listen();
  console.log("工作目录:", workDir);

  const messages: any[] = [{ role: "user", content: TASK }];
  let final = "";
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    const res = await fetch(`${api}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: platform.key, tools: PI_TOOLS, messages }),
    });
    const body = await res.json() as any;
    if (res.status !== 200) { console.log("HTTP", res.status, JSON.stringify(body)); break; }
    const message = body.choices[0].message;
    const calls = message.tool_calls ?? [];
    console.log(`\n=== 轮 ${round} finish=${body.choices[0].finish_reason} calls=${calls.length}`);
    if (calls.length === 0) {
      final = String(message.content ?? "");
      console.log("最终回答:", final.slice(0, 600));
      break;
    }
    messages.push(message);
    for (const call of calls) {
      const args = JSON.parse(call.function.arguments);
      console.log(`  调用 ${call.function.name}:`, JSON.stringify(args).slice(0, 200));
      const output = await execTool(call.function.name, args);
      console.log(`  结果:`, output.slice(0, 200).replace(/\n/g, " ⏎ "));
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
  }
  console.log("\n==== 工作目录文件 ====");
  console.log(await readdir(workDir));
  try {
    const result = await run("python3", ["heart.py"], { cwd: workDir, timeout: 20000, encoding: "utf8" });
    console.log("==== 运行 heart.py ====\n" + result.stdout.slice(0, 1600));
  } catch (error) { console.log("运行 heart.py 失败:", String((error as Error).message).slice(0, 300)); }
} finally {
  await server?.close().catch(() => undefined);
  await supervisor?.stop().catch(() => undefined);
  process.exit(0);
}
