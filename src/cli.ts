import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { executeTask } from "./dag.ts";
import { DEFAULT_CONTEXT } from "./executor.ts";
import { ProtocolError } from "./errors.ts";
import type { Task } from "./protocol.ts";
import { scanTasks } from "./scanner.ts";

function usage(): void {
  console.log(`webpilot

用法:
  node src/cli.ts validate <file>
  node src/cli.ts run <file> [--workdir DIR] [--allow-network] [--concurrency N]

说明:
  从文件文本中扫描 webpilot JSON 动作/计划并执行。
  顶层 action 用 kind="action"；多节点 DAG 用 kind="plan"。`);
}

function optionValue(args: string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value) throw new ProtocolError(`${name} 需要值`);
  return value;
}

async function loadTasks(file: string): Promise<Task[]> {
  const text = await readFile(resolve(file), "utf8");
  const report = scanTasks(text);
  if (report.errors.length > 0) {
    for (const error of report.errors) console.error(`块 ${error.blockIndex}: ${error.message}`);
    throw new ProtocolError(`扫描到 ${report.errors.length} 个格式错误`);
  }
  if (report.tasks.length === 0) throw new ProtocolError("没有找到有效 webpilot 任务块");
  return report.tasks;
}

async function main(): Promise<void> {
  const [command, file, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help" || !file) {
    usage();
    return;
  }
  if (command !== "validate" && command !== "run") {
    usage();
    throw new ProtocolError(`未知命令: ${command}`);
  }
  const tasks = await loadTasks(file);
  for (const task of tasks) {
    console.log(`[${task.kind}] ${task.id}`);
    if (task.kind === "plan") {
      for (const node of task.nodes) console.log(`  - ${node.id}: ${node.tool}${node.deps?.length ? ` <- ${node.deps.join(", ")}` : ""}`);
    }
  }
  if (command === "validate") return;

  const workdir = resolve(optionValue(rest, "--workdir", process.cwd())!);
  const allowNetwork = rest.includes("--allow-network");
  const concurrencyRaw = optionValue(rest, "--concurrency", "4")!;
  const concurrency = Number(concurrencyRaw);
  const ctx = { ...DEFAULT_CONTEXT, workdir, allowNetwork };
  for (const task of tasks) {
    const results = await executeTask(task, { ctx, concurrency });
    for (const [id, result] of results) {
      console.log(`\n--- ${id} ---\n${result}`);
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
