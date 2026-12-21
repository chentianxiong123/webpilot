import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadPlatformConfigFile } from "./config.ts";
import { DEFAULT_CONTEXT, runTool } from "./executor.ts";
import { buildOpenAiToolCall, parseOpenAiToolArguments, parseToolBlocks } from "./tool_format.ts";
import { OpenAiServer } from "./server.ts";
import { TargetSupervisor } from "./targets.ts";

function usage(): void {
  console.log(`webpilot

用法:
  node src/cli.ts parse <file>
  node src/cli.ts run <file> [--workdir DIR]
  node src/cli.ts serve --platform <platform.json> --cdp <url> [--state-dir state] [--port 8787] [--token KEY] [--workdir DIR]

输入是老项目的工具块格式：
  工具 Bash
  command=ls -la`);
}

function optionValue(args: string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  return args[index + 1];
}

async function main(): Promise<void> {
  const [command, file, ...rest] = process.argv.slice(2);
  if (!command || command === "-h" || command === "--help") {
    usage();
    return;
  }
  if (command === "serve") {
    const platformFile = optionValue(rest, "--platform");
    const cdpUrl = optionValue(rest, "--cdp");
    if (!platformFile || !cdpUrl) throw new Error("serve 需要 --platform 和 --cdp");
    const platform = await loadPlatformConfigFile(platformFile);
    const stateDir = resolve(optionValue(rest, "--state-dir", "state")!);
    const workdir = resolve(optionValue(rest, "--workdir", process.cwd())!);
    const port = Number(optionValue(rest, "--port", "8787"));
    const token = optionValue(rest, "--token");
    const supervisor = new TargetSupervisor({
      cdpUrl,
      platforms: [platform],
      stateDir,
      agent: { execute: (name, args) => runTool(name, args, { ...DEFAULT_CONTEXT, workdir }) },
    });
    await supervisor.start();
    const server = new OpenAiServer({
      backend: {
        models: () => [platform.key],
        prompt: (model, text) => supervisor.prompt(model, text),
      },
      port,
      ...(token ? { token } : {}),
    });
    const base = await server.listen();
    console.log(`webpilot OpenAI API: ${base}/v1`);
    return;
  }
  if (!file) {
    usage();
    return;
  }
  if (command !== "parse" && command !== "run") {
    usage();
    throw new Error(`未知命令: ${command}`);
  }
  const text = await readFile(resolve(file), "utf8");
  const parsed = parseToolBlocks(text);
  if (parsed.calls.length === 0) throw new Error("没有解析到工具块");
  const toolCalls = parsed.calls.map((call) => buildOpenAiToolCall(call));
  console.log(JSON.stringify({ content: parsed.text, tool_calls: toolCalls }, null, 2));
  if (command === "parse") return;

  const workdir = resolve(optionValue(rest, "--workdir", process.cwd())!);
  const ctx = { ...DEFAULT_CONTEXT, workdir };
  for (const call of toolCalls) {
    const args = parseOpenAiToolArguments(call);
    const result = await runTool(call.function.name, args, ctx);
    console.log(`\n--- ${call.function.name} ---\n${result}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
