import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadAppConfigFile, type ChatPlatformConfig } from "./config.ts";
import { DEFAULT_CONTEXT, runTool } from "./executor.ts";
import { buildOpenAiToolCall, parseOpenAiToolArguments, parseToolBlocks } from "./tool_format.ts";
import { OpenAiServer } from "./server.ts";
import { TargetSupervisor } from "./targets.ts";
import { ProfileManager } from "./profiles.ts";

function usage(): void {
  console.log(`webpilot

用法:
  node src/cli.ts parse <file>
  node src/cli.ts run <file> [--workdir DIR]
  node src/cli.ts serve --platform <platform.json> --cdp <url> [--state-dir state] [--port 8787] [--token KEY] [--workdir DIR]
  node src/cli.ts serve --config <config.json> [--cdp <url>] [--state-dir state] [--port 8787] [--token KEY] [--workdir DIR]
  node src/cli.ts profiles list --root <dir>
  node src/cli.ts profiles create --root <dir> <name>
  node src/cli.ts profiles inspect --root <dir> <name>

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
  if (command === "profiles") {
    const sub = file;
    const root = optionValue(rest, "--root");
    const names = rest.filter((arg, index) => !arg.startsWith("--") && rest[index - 1] !== "--root");
    if (!root || !sub) throw new Error("profiles 需要子命令和 --root <dir>");
    const manager = new ProfileManager(root);
    if (sub === "list") {
      console.log(JSON.stringify(await manager.list(), null, 2));
      return;
    }
    const name = names[0];
    if (!name) throw new Error(`profiles ${sub} 需要 name`);
    if (sub === "create") console.log(JSON.stringify(await manager.create(name), null, 2));
    else if (sub === "inspect") console.log(JSON.stringify(await manager.inspect(name), null, 2));
    else throw new Error(`未知 profiles 子命令: ${sub}`);
    return;
  }
  if (command === "serve") {
    const files: string[] = [];
    const configFile = optionValue(rest, "--config");
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--platform" && rest[i + 1]) files.push(rest[i + 1]!);
    }
    if (configFile) files.push(configFile);
    if (files.length === 0) throw new Error("serve 需要 --platform 或 --config");
    const platforms: ChatPlatformConfig[] = [];
    let configCdp: string | undefined;
    let configState: string | undefined;
    for (const file of files) {
      const loaded = await loadAppConfigFile(file);
      platforms.push(...loaded.platforms);
      configCdp = loaded.cdp_url ?? configCdp;
      configState = loaded.state_dir ?? configState;
    }
    const keys = new Set(platforms.map((p) => p.key));
    if (keys.size !== platforms.length) throw new Error("多个配置中存在重复平台 key");
    const cdpUrl = optionValue(rest, "--cdp", configCdp);
    if (!cdpUrl) throw new Error("serve 需要 --cdp 或配置中的 cdp_url");
    const stateDir = resolve(optionValue(rest, "--state-dir", configState ?? "state")!);
    const workdir = resolve(optionValue(rest, "--workdir", process.cwd())!);
    const port = Number(optionValue(rest, "--port", "8787"));
    const token = optionValue(rest, "--token");
    const supervisor = new TargetSupervisor({
      cdpUrl,
      platforms,
      stateDir,
      agent: { execute: (name, args) => runTool(name, args, { ...DEFAULT_CONTEXT, workdir }) },
    });
    await supervisor.start();
    const server = new OpenAiServer({
      backend: {
        models: () => platforms.map((p) => p.key),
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
