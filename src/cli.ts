import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadAppConfigFile, type ChatPlatformConfig, type RateLimitConfig } from "./config.ts";
import { buildOpenAiToolCall, parseToolBlocks } from "./tool_format.ts";
import { OpenAiServer, type ServerOptions } from "./server.ts";
import { setLogger } from "./log.ts";
import { UsageLedger } from "./usage.ts";
import { TargetSupervisor } from "./targets.ts";
import { RATE_LIMIT_DEFAULTS } from "./rate_limits.ts";
import { ProfileManager } from "./profiles.ts";
import { SessionPool, sessionKey } from "./sessions.ts";
import { moveWindowOffscreen, waitForCdp } from "./browser.ts";

function usage(): void {
  console.log(`webpilot

用法:
  node src/cli.ts parse <file>
  node src/cli.ts serve --platform <platform.json> --cdp <url> [--state-dir state] [--port 8787] [--token KEY]
      [--max-rounds-per-day N] [--platform-cooldown-s N]
      [--ask-interval-min-ms N] [--ask-interval-max-ms N]
  node src/cli.ts serve --config <config.json> [--cdp <url>] [--state-dir state] [--port 8787] [--token KEY]
      [--max-rounds-per-day N] [--platform-cooldown-s N]
      [--ask-interval-min-ms N] [--ask-interval-max-ms N]
  node src/cli.ts profiles list --root <dir>
  node src/cli.ts profiles create --root <dir> <name>
  node src/cli.ts profiles inspect --root <dir> <name>
  node src/cli.ts profiles launch --root <dir> <name> --port 9222 [--headless] [--visible]
  node src/cli.ts sessions [list] --state-dir state [--platform <key>]
  node src/cli.ts sessions clear --state-dir state (--platform <key> | --key <平台#会话id>)
  node src/cli.ts usage --state-dir state

说明:
  serve 是 OpenAI 兼容网关：网页输出工具块 → assistant tool_calls；
  由外部客户端（如 pi）执行工具；下一次请求带 role=tool 结果回灌网页。
  sessions / usage 是纯读文件的对账命令，不连浏览器、不发请求。`);
}

function optionValue(args: string[], name: string, fallback?: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  return args[index + 1];
}

/**
 * serve 的后端适配层：全部转给 TargetSupervisor。
 *
 * 抽成函数是因为漏接一个方法不会报错，只会在真机上表现为“每轮都换会话”——
 * 之前漏接了 handoverHash / markHandover，页面被反复清空。现在有测试盯这张接线表。
 */
export function supervisorBackend(
  supervisor: TargetSupervisor,
  platforms: ChatPlatformConfig[],
): NonNullable<ServerOptions["backend"]> {
  return {
    models: () => platforms.map((p) => p.key),
    ask: (model, text, stage, sessionId, opts) => supervisor.chat(model, text, stage, sessionId, opts),
    setupState: (model, sessionId) => supervisor.setupState(model, sessionId),
    rankSessions: (blob) => supervisor.rankSessions(blob),
    markRotation: (model, sessionId) => supervisor.markRotation(model, sessionId),
    hasRotation: (model, sessionId) => supervisor.hasRotation(model, sessionId),
    rotate: (model, sessionId) => supervisor.rotate(model, sessionId),
    handoverHash: (model, sessionId) => supervisor.handoverHash(model, sessionId),
    markHandover: (model, sessionId, hash) => supervisor.markHandover(model, sessionId, hash),
    sessionStatus: () => supervisor.sessionStatus(),
    rebaseSession: (model, mode, tokens) => supervisor.rebaseSession(model, mode, tokens),
  };
}

async function main(): Promise<void> {
  const raw = process.argv.slice(2);
  const command = raw[0];
  const rest = raw.slice(1);
  if (!command || command === "-h" || command === "--help") {
    usage();
    return;
  }
  if (command === "profiles") {
    const sub = rest[0];
    const pargs = rest.slice(1);
    const root = optionValue(pargs, "--root");
    const names = pargs.filter((arg, index) => !arg.startsWith("--") && pargs[index - 1] !== "--root");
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
    else if (sub === "launch") {
      const port = Number(optionValue(pargs, "--port", "9222"));
      const headless = pargs.includes("--headless");
      // 默认把窗口放到屏幕外：之后 bringToFront 只切 tab，不抢用户焦点。--visible 可关。
      // 位置写在启动参数里（运行期 setWindowBounds 会被窗口管理器夹回来）。
      const visible = pargs.includes("--visible");
      const offscreen = !visible && !headless;
      const launched = await manager.launch(name, port, { headless, offscreen });
      await waitForCdp(launched.cdp_url);
      console.log(JSON.stringify({
        cdp_url: launched.cdp_url,
        pid: launched.pid,
        profile: launched.profile,
        cache_dir: manager.cacheDir(),
        window: visible || headless ? "visible" : "offscreen",
      }, null, 2));
    } else throw new Error(`未知 profiles 子命令: ${sub}`);
    return;
  }
  if (command === "sessions") {
    // 不带子命令就是 list（`sessions --state-dir state` 要能用）
    const hasSub = Boolean(rest[0]) && !rest[0]!.startsWith("--");
    const sub = hasSub ? rest[0]! : "list";
    const sargs = hasSub ? rest.slice(1) : rest;
    const stateDir = resolve(optionValue(sargs, "--state-dir", "state")!);
    const pool = new SessionPool(stateDir);
    if (sub === "list") {
      const platform = optionValue(sargs, "--platform");
      const entries = (await pool.list()).filter((entry) => !platform || entry.platform === platform);
      console.log(JSON.stringify(entries.map((entry) => ({
        key: sessionKey(entry.platform, entry.session_id),
        platform: entry.platform,
        session_id: entry.session_id,
        cid: entry.cid,
        turns: entry.turns,
        calls: entry.calls,
        setup: entry.setup,
        seed_tokens: entry.seed_tokens,
        sent_tokens: entry.sent_tokens,
        answer_tokens: entry.answer_tokens,
        context_tokens: entry.context_tokens,
        page_tokens: entry.page_tokens ?? 0,
        last_used: entry.last_used,
      })), null, 2));
      return;
    }
    if (sub === "clear") {
      const platform = optionValue(sargs, "--platform");
      const key = optionValue(sargs, "--key");
      if (!platform && !key) throw new Error("sessions clear 需要 --platform 或 --key");
      if (key) await pool.clear(key);
      else await pool.clearPlatform(platform!);
      console.log(JSON.stringify({ cleared: key ?? platform }));
      return;
    }
    throw new Error(`未知 sessions 子命令: ${sub}（只有 list / clear）`);
  }
  if (command === "usage") {
    const stateDir = resolve(optionValue(rest, "--state-dir", "state")!);
    console.log(JSON.stringify(await new UsageLedger(stateDir).read(), null, 2));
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
    let configRateLimit: RateLimitConfig = {};
    for (const file of files) {
      const loaded = await loadAppConfigFile(file);
      platforms.push(...loaded.platforms);
      configCdp = loaded.cdp_url ?? configCdp;
      configState = loaded.state_dir ?? configState;
      if (loaded.rate_limit) {
        if (loaded.rate_limit.max_rounds_per_day !== undefined) configRateLimit.max_rounds_per_day = loaded.rate_limit.max_rounds_per_day;
        if (loaded.rate_limit.platform_cooldown_s !== undefined) configRateLimit.platform_cooldown_s = loaded.rate_limit.platform_cooldown_s;
        if (loaded.rate_limit.ask_interval_min_ms !== undefined) configRateLimit.ask_interval_min_ms = loaded.rate_limit.ask_interval_min_ms;
        if (loaded.rate_limit.ask_interval_max_ms !== undefined) configRateLimit.ask_interval_max_ms = loaded.rate_limit.ask_interval_max_ms;
      }
    }
    const keys = new Set(platforms.map((p) => p.key));
    if (keys.size !== platforms.length) throw new Error("多个配置中存在重复平台 key");
    const cdpUrl = optionValue(rest, "--cdp", configCdp);
    if (!cdpUrl) throw new Error("serve 需要 --cdp 或配置中的 cdp_url");
    const stateDir = resolve(optionValue(rest, "--state-dir", configState ?? "state")!);
    const port = Number(optionValue(rest, "--port", "8787"));
    const host = optionValue(rest, "--host");
    const usageInResponse = !rest.includes("--no-usage");
    const token = optionValue(rest, "--token");
    const maxRoundsRaw = optionValue(rest, "--max-rounds-per-day");
    const cooldownRaw = optionValue(rest, "--platform-cooldown-s");
    const rateLimit: RateLimitConfig = { ...configRateLimit };
    if (maxRoundsRaw !== undefined) {
      const n = Number(maxRoundsRaw);
      if (!Number.isFinite(n) || n < 0) throw new Error("--max-rounds-per-day 必须是非负数字");
      rateLimit.max_rounds_per_day = n;
    }
    if (cooldownRaw !== undefined) {
      const n = Number(cooldownRaw);
      if (!Number.isFinite(n) || n < 0) throw new Error("--platform-cooldown-s 必须是非负数字");
      rateLimit.platform_cooldown_s = n;
    }
    // 提问前随机间隔（老项目 min_interval/max_interval，设置里 2~9 秒）
    const intervalMinRaw = optionValue(rest, "--ask-interval-min-ms");
    const intervalMaxRaw = optionValue(rest, "--ask-interval-max-ms");
    for (const [flag, raw, field] of [
      ["--ask-interval-min-ms", intervalMinRaw, "ask_interval_min_ms"],
      ["--ask-interval-max-ms", intervalMaxRaw, "ask_interval_max_ms"],
    ] as const) {
      if (raw === undefined) continue;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${flag} 必须是非负数字`);
      rateLimit[field] = n;
    }
    const supervisor = new TargetSupervisor({
      cdpUrl,
      platforms,
      stateDir,
      ...(Object.keys(rateLimit).length > 0 ? { rateLimit } : {}),
    });
    await supervisor.start();
    const server = new OpenAiServer({
      backend: supervisorBackend(supervisor, platforms),
      port,
      usage: new UsageLedger(stateDir),
      usageInResponse,
      ...(host ? { host } : {}),
      ...(token ? { token } : {}),
      allowOnlyPi: true,
    });
    setLogger((line) => console.error(`${new Date().toISOString().slice(11, 19)} ${line}`));
    const base = await server.listen();
    console.log(`webpilot OpenAI API: ${base}/v1`);
    // 把护栏参数打在日志里：撞上限时一眼能看出是多少、在哪。
    console.log(
      `限速：每日 ${rateLimit.max_rounds_per_day ?? RATE_LIMIT_DEFAULTS.max_rounds_per_day} 轮 / `
      + `失败冷却 ${rateLimit.platform_cooldown_s ?? RATE_LIMIT_DEFAULTS.platform_cooldown_s}s，`
      + `提问间隔 ${rateLimit.ask_interval_min_ms ?? 0}~${rateLimit.ask_interval_max_ms ?? 0}ms，`
      + `计数文件 ${stateDir}/limits.json`,
    );
    return;
  }
  if (command !== "parse") {
    usage();
    throw new Error(`未知命令: ${command}`);
  }
  const file = rest[0];
  if (!file) {
    usage();
    return;
  }
  const text = await readFile(resolve(file), "utf8");
  const parsed = parseToolBlocks(text);
  if (parsed.calls.length === 0) throw new Error("没有解析到工具块");
  const toolCalls = parsed.calls.map((call) => buildOpenAiToolCall(call));
  console.log(JSON.stringify({ content: parsed.text, tool_calls: toolCalls }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
