/** 确定性本地执行器。网页内容是不可信输入，所有路径/网络行为在这里受控。 */
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { ToolError } from "./errors.ts";

export interface ToolContext {
  workdir: string;
  timeoutMs: number;
  maxOutputBytes: number;
  allowNetwork: boolean;
}

export const DEFAULT_CONTEXT: ToolContext = {
  workdir: process.cwd(),
  timeoutMs: 30_000,
  maxOutputBytes: 256 * 1024,
  allowNetwork: false,
};

export type ToolRunner = (name: string, args: Record<string, unknown>) => Promise<string>;

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "") throw new ToolError(`参数 "${key}" 必须是非空字符串`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolError(`参数 "${key}" 必须是字符串`);
  return value;
}

function optionalNumber(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ToolError(`参数 "${key}" 必须是正数`);
  }
  return value;
}

function truncate(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8") + `\n...[截断，原始 ${buf.length} 字节]`;
}

function safePath(ctx: ToolContext, pathValue: string): string {
  const target = isAbsolute(pathValue) ? resolve(pathValue) : resolve(ctx.workdir, pathValue);
  const rel = relative(ctx.workdir, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ToolError(`路径越出工作目录: ${pathValue}`);
  }
  return target;
}

async function computerExec(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const cmd = requireString(args, "cmd");
  const requested = optionalNumber(args, "timeout_ms");
  const timeoutMs = Math.min(requested ?? ctx.timeoutMs, ctx.timeoutMs);

  return await new Promise<string>((resolvePromise, reject) => {
    const child = spawn("/bin/bash", ["-lc", cmd], {
      cwd: ctx.workdir,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ToolError(`命令启动失败: ${error.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const out = truncate(Buffer.concat(stdout).toString("utf8"), ctx.maxOutputBytes);
      const err = truncate(Buffer.concat(stderr).toString("utf8"), ctx.maxOutputBytes);
      const status = timedOut ? `timeout (${timeoutMs}ms)` : String(code);
      resolvePromise(`exit_code=${status}\nstdout:\n${out}\nstderr:\n${err}`);
    });
  });
}

async function fileRead(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const target = safePath(ctx, requireString(args, "path"));
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) throw new ToolError(`文件不存在: ${args.path as string}`);
  if (info.size > ctx.maxOutputBytes) {
    throw new ToolError(`文件超过读取上限 ${ctx.maxOutputBytes} 字节: ${args.path as string}`);
  }
  return truncate(await readFile(target, "utf8"), ctx.maxOutputBytes);
}

async function fileWrite(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const target = safePath(ctx, requireString(args, "path"));
  const content = requireString({ content: args.content }, "content");
  await mkdir(resolve(target, ".."), { recursive: true });
  await writeFile(target, content, "utf8");
  return `wrote ${Buffer.byteLength(content, "utf8")} bytes to ${relative(ctx.workdir, target)}`;
}

async function fileList(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const target = safePath(ctx, optionalString(args, "path") ?? ".");
  const info = await stat(target).catch(() => null);
  if (!info || !info.isDirectory()) throw new ToolError(`目录不存在: ${relative(ctx.workdir, target)}`);
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return entries.map((entry) => `${entry.isDirectory() ? "d" : "-"} ${entry.name}`).join("\n");
}

async function httpRequest(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  if (!ctx.allowNetwork) throw new ToolError("网络工具未启用（--allow-network）");
  const url = requireString(args, "url");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError(`非法 URL: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError(`只允许 http/https: ${url}`);
  }
  const method = (optionalString(args, "method") ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  if (args.headers !== undefined) {
    if (typeof args.headers !== "object" || args.headers === null || Array.isArray(args.headers)) {
      throw new ToolError(`参数 "headers" 必须是对象`);
    }
    for (const [key, value] of Object.entries(args.headers as Record<string, unknown>)) {
      if (typeof value !== "string") throw new ToolError(`header ${key} 必须是字符串`);
      headers[key] = value;
    }
  }
  const body = optionalString(args, "body");
  const init: RequestInit = {
    method,
    headers,
    signal: AbortSignal.timeout(ctx.timeoutMs),
  };
  if (method !== "GET" && method !== "HEAD" && body !== undefined) init.body = body;
  const response = await fetch(parsed, init);
  const text = truncate(await response.text(), ctx.maxOutputBytes);
  return `status=${response.status}\n${text}`;
}

const TOOLS: Record<string, (ctx: ToolContext, args: Record<string, unknown>) => Promise<string>> = {
  "computer.exec": computerExec,
  "file.read": fileRead,
  "file.write": fileWrite,
  "file.list": fileList,
  "http.request": httpRequest,
};

export function toolNames(): string[] {
  return Object.keys(TOOLS).sort();
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext = DEFAULT_CONTEXT,
): Promise<string> {
  const tool = TOOLS[name];
  if (!tool) throw new ToolError(`未知工具: ${name}（可用: ${toolNames().join(", ")}）`);
  return await tool(ctx, args);
}

export function makeToolRunner(ctx: ToolContext): ToolRunner {
  return (name, args) => runTool(name, args, ctx);
}
