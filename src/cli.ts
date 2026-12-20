import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DEFAULT_CONTEXT, runTool } from "./executor.ts";
import { ProtocolError } from "./errors.ts";
import { scanActions } from "./scanner.ts";

function usage(): void {
  console.log(`webpilot

用法:
  node src/cli.ts validate <file>
  node src/cli.ts run <file> [--workdir DIR]`);
}

function optionValue(args: string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (!value) throw new ProtocolError(`${name} 需要值`);
  return value;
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
  const text = await readFile(resolve(file), "utf8");
  const report = scanActions(text);
  if (report.errors.length > 0) {
    for (const error of report.errors) console.error(`块 ${error.blockIndex}: ${error.message}`);
    throw new ProtocolError(`扫描到 ${report.errors.length} 个格式错误`);
  }
  if (report.actions.length === 0) throw new ProtocolError("没有找到有效动作块");
  for (const action of report.actions) {
    console.log(`[${action.tool}] ${JSON.stringify(action.args)}`);
  }
  if (command === "validate") return;

  const workdir = resolve(optionValue(rest, "--workdir", process.cwd())!);
  const ctx = { ...DEFAULT_CONTEXT, workdir };
  for (const action of report.actions) {
    const result = await runTool(action.tool, action.args, ctx);
    console.log(`\n--- ${action.tool} ---\n${result}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
