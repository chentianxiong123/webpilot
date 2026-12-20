/** 本地工具执行器：工具名与参数对齐 pi 内置工具（read/write/edit/bash/ls/find/grep）。 */
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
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
  maxOutputBytes: 50 * 1024,
  allowNetwork: false,
};

export type ToolRunner = (name: string, args: Record<string, unknown>) => Promise<string>;
export type ToolFunction = (ctx: ToolContext, args: Record<string, unknown>) => Promise<string>;

const TOOL_SCHEMAS = {
  read: "read({path, offset?, limit?})",
  write: "write({path, content})",
  edit: "edit({path, edits: [{oldText, newText}]})",
  bash: "bash({command, timeout?})",
  ls: "ls({path?, limit?})",
  find: "find({pattern, path?, limit?})",
  grep: "grep({pattern, path?, glob?, ignoreCase?, literal?, context?, limit?})",
} as const;

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new ToolError(`参数 "${key}" 必须是字符串`);
  return value;
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ToolError(`参数 "${key}" 必须是字符串`);
  return value;
}

function optionalPositiveInt(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new ToolError(`参数 "${key}" 必须是正数`);
  }
  return Math.floor(value);
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ToolError(`参数 "${key}" 必须是布尔值`);
  return value;
}

function safePath(ctx: ToolContext, pathValue: string): string {
  const target = isAbsolute(pathValue) ? resolve(pathValue) : resolve(ctx.workdir, pathValue);
  const rel = relative(ctx.workdir, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new ToolError(`路径越出工作目录: ${pathValue}`);
  }
  return target;
}

function truncateHead(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8") + `\n\n[输出被截断，原始 ${buf.length} 字节]`;
}

function truncateTailLines(text: string, maxLines: number, maxBytes: number): string {
  let lines = text.split("\n");
  if (lines.length > maxLines) lines = lines.slice(lines.length - maxLines);
  let out = lines.join("\n");
  const buf = Buffer.from(out, "utf8");
  if (buf.length > maxBytes) out = buf.subarray(buf.length - maxBytes).toString("utf8");
  return out;
}

async function readTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const pathValue = requireString(args, "path");
  const target = safePath(ctx, pathValue);
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) throw new ToolError(`文件不存在或不是文件: ${pathValue}`);

  const offset = optionalPositiveInt(args, "offset") ?? 1;
  const limit = optionalPositiveInt(args, "limit") ?? 2000;
  const raw = await readFile(target, "utf8");
  const lines = raw.split("\n");
  if (offset > lines.length) throw new ToolError(`offset ${offset} 超出文件行数（共 ${lines.length} 行）`);
  const selected = lines.slice(offset - 1, offset - 1 + limit);
  let text = selected.join("\n");
  text = truncateHead(text, ctx.maxOutputBytes);

  const lastLine = offset - 1 + selected.length;
  if (lastLine < lines.length) {
    text += `\n\n[显示第 ${offset}-${lastLine} 行，共 ${lines.length} 行；用 offset 继续读取]`;
  }
  return text;
}

async function writeTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const pathValue = requireString(args, "path");
  const content = requireString(args, "content");
  const target = safePath(ctx, pathValue);
  await mkdir(resolve(target, ".."), { recursive: true });
  await writeFile(target, content, "utf8");
  return `Successfully wrote to ${pathValue}`;
}

interface Edit {
  oldText: string;
  newText: string;
}

function parseEdits(value: unknown): Edit[] {
  if (!Array.isArray(value) || value.length === 0) throw new ToolError(`参数 "edits" 必须是非空数组`);
  return value.map((item, index) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new ToolError(`edits[${index}] 必须是对象`);
    }
    const record = item as Record<string, unknown>;
    const oldText = requireString(record, "oldText");
    const newText = requireString(record, "newText");
    if (oldText === "") throw new ToolError(`edits[${index}].oldText 不能为空`);
    return { oldText, newText };
  });
}

function applyEdits(content: string, pathValue: string, edits: Edit[]): string {
  const spans: Array<{ start: number; end: number; newText: string }> = [];
  for (const [index, edit] of edits.entries()) {
    let start = content.indexOf(edit.oldText);
    if (start < 0) throw new ToolError(`edits[${index}].oldText 在 ${pathValue} 中不存在`);
    const second = content.indexOf(edit.oldText, start + edit.oldText.length);
    if (second >= 0) throw new ToolError(`edits[${index}].oldText 在 ${pathValue} 中不唯一`);
    spans.push({ start, end: start + edit.oldText.length, newText: edit.newText });
  }
  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.start < spans[i - 1]!.end) throw new ToolError(`edits 之间存在重叠区域`);
  }
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += content.slice(cursor, span.start) + span.newText;
    cursor = span.end;
  }
  return out + content.slice(cursor);
}

async function editTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const pathValue = requireString(args, "path");
  const edits = parseEdits(args.edits);
  const target = safePath(ctx, pathValue);
  const info = await stat(target).catch(() => null);
  if (!info || !info.isFile()) throw new ToolError(`文件不存在或不是文件: ${pathValue}`);
  const original = await readFile(target, "utf8");
  const next = applyEdits(original, pathValue, edits);
  await writeFile(target, next, "utf8");
  return `Successfully replaced ${edits.length} block(s) in ${pathValue}.`;
}

async function bashTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const command = requireString(args, "command");
  const timeoutSeconds = optionalPositiveInt(args, "timeout");
  const timeoutMs = Math.min((timeoutSeconds ?? ctx.timeoutMs / 1000) * 1000, ctx.timeoutMs);

  return await new Promise<string>((resolvePromise, reject) => {
    const child = spawn("/bin/bash", ["-lc", command], {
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
      const combined = Buffer.concat([...stdout, ...stderr]).toString("utf8");
      const truncated = truncateTailLines(combined, 2000, ctx.maxOutputBytes);
      let text = truncated.length > 0 ? truncated : "(no output)";
      if (truncated !== combined) {
        const fullPath = join(tmpdir(), `webpilot-bash-${process.pid}-${Date.now()}.log`);
        void writeFile(fullPath, combined, "utf8").catch(() => undefined);
        text += `\n\n[输出已截断，完整输出: ${fullPath}]`;
      }
      if (timedOut) {
        resolvePromise(`${text}\n\nCommand timed out after ${timeoutMs / 1000} seconds`);
        return;
      }
      if (code === null) {
        resolvePromise(`${text}\n\nCommand terminated without an exit code`);
        return;
      }
      if (code !== 0) {
        resolvePromise(`${text}\n\nCommand exited with code ${code}`);
        return;
      }
      resolvePromise(text);
    });
  });
}

async function lsTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const pathValue = optionalString(args, "path") ?? ".";
  const limit = optionalPositiveInt(args, "limit") ?? 500;
  const target = safePath(ctx, pathValue);
  const info = await stat(target).catch(() => null);
  if (!info) throw new ToolError(`路径不存在: ${pathValue}`);
  if (!info.isDirectory()) throw new ToolError(`不是目录: ${pathValue}`);
  const entries = await readdir(target, { withFileTypes: true });
  entries.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const results: string[] = [];
  for (const entry of entries) {
    if (results.length >= limit) break;
    results.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
  }
  if (results.length === 0) return "(empty directory)";
  let out = results.join("\n");
  if (entries.length > limit) out += `\n\n[仅显示前 ${limit} 项，共 ${entries.length} 项]`;
  return truncateHead(out, ctx.maxOutputBytes);
}

/** 简化 glob：*、**、?，支持目录前缀匹配；不含扩展 glob。 */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        out += ".*";
        i += 1;
        if (normalized[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${out}$`);
}

async function walkFiles(root: string, skipGit: boolean): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules") continue;
      if (skipGit && entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out.sort();
}

async function findTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const pattern = requireString(args, "pattern");
  const searchPath = safePath(ctx, optionalString(args, "path") ?? ".");
  const limit = optionalPositiveInt(args, "limit") ?? 1000;
  const info = await stat(searchPath).catch(() => null);
  if (!info || !info.isDirectory()) throw new ToolError(`目录不存在: ${args.path ?? "."}`);
  const re = globToRegExp(pattern);
  const all = await walkFiles(searchPath, true);
  const matched: string[] = [];
  for (const file of all) {
    const rel = relative(searchPath, file).replace(/\\/g, "/");
    if (re.test(rel) || re.test(basename(rel))) matched.push(rel);
    if (matched.length >= limit) break;
  }
  if (matched.length === 0) return "No files found matching pattern";
  let out = matched.join("\n");
  if (all.length > matched.length && matched.length >= limit) out += `\n\n[仅显示前 ${limit} 个结果]`;
  return truncateHead(out, ctx.maxOutputBytes);
}

async function grepTool(ctx: ToolContext, args: Record<string, unknown>): Promise<string> {
  const pattern = requireString(args, "pattern");
  const searchPath = safePath(ctx, optionalString(args, "path") ?? ".");
  const glob = optionalString(args, "glob");
  const ignoreCase = optionalBoolean(args, "ignoreCase") ?? false;
  const literal = optionalBoolean(args, "literal") ?? false;
  const contextLines = optionalPositiveInt(args, "context") ?? 0;
  const limit = optionalPositiveInt(args, "limit") ?? 100;
  const info = await stat(searchPath).catch(() => null);
  if (!info) throw new ToolError(`路径不存在: ${args.path ?? "."}`);

  const flags = ignoreCase ? "i" : "";
  let re: RegExp;
  try {
    re = literal ? new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags) : new RegExp(pattern, flags);
  } catch (error) {
    throw new ToolError(`正则无效: ${(error as Error).message}`);
  }
  const globRe = glob ? globToRegExp(glob) : null;
  const files = info.isDirectory() ? await walkFiles(searchPath, true) : [searchPath];
  const output: string[] = [];
  let matches = 0;

  for (const file of files) {
    const rel = info.isDirectory() ? relative(searchPath, file).replace(/\\/g, "/") : basename(file);
    if (globRe && !globRe.test(rel) && !globRe.test(basename(rel))) continue;
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (!re.test(lines[i]!)) continue;
      if (matches >= limit) break;
      const from = Math.max(0, i - contextLines);
      const to = Math.min(lines.length - 1, i + contextLines);
      for (let j = from; j <= to; j += 1) {
        const marker = j === i ? ":" : "-";
        output.push(`${rel}${marker}${j + 1}${marker}${lines[j]}`);
      }
      matches += 1;
    }
    if (matches >= limit) break;
  }

  if (output.length === 0) return "No matches found";
  let out = output.join("\n");
  if (matches >= limit) out += `\n\n[已达到 ${limit} 条匹配上限]`;
  return truncateHead(out, ctx.maxOutputBytes);
}

const TOOLS: Record<string, ToolFunction> = {
  read: readTool,
  write: writeTool,
  edit: editTool,
  bash: bashTool,
  ls: lsTool,
  find: findTool,
  grep: grepTool,
};

export function toolNames(): string[] {
  return Object.keys(TOOLS).sort();
}

export function toolSchemas(): Record<string, string> {
  return { ...TOOL_SCHEMAS };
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
