/** 本地工具执行器：默认集对齐 pi（read / bash / edit / write），工具越少越稳。 */
import { spawn } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { ToolError } from "./errors.ts";
import type { ToolDefinition } from "./tool_format.ts";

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
  bash: "bash({command, timeout?})",
  edit: "edit({path, edits: [{oldText, newText}]})",
  write: "write({path, content})",
} as const;

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read",
      description: "读取工作目录内文件",
      parameters: {
        properties: {
          path: { type: "string" },
          offset: { type: "integer" },
          limit: { type: "integer" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "bash",
      description: "在工作目录执行 bash 命令",
      parameters: {
        properties: {
          command: { type: "string" },
          timeout: { type: "integer" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "edit",
      description: "按 oldText/newText 修改文件",
      parameters: {
        properties: {
          path: { type: "string" },
          edits: { type: "array" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write",
      description: "写入文件",
      parameters: {
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
      },
    },
  },
];

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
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

function safePath(ctx: ToolContext, pathValue: string): string {
  const target = isAbsolute(pathValue) ? resolve(pathValue) : resolve(ctx.workdir, pathValue);
  const rel = relative(ctx.workdir, target);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new ToolError(`路径越出工作目录: ${pathValue}`);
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
  const lines = (await readFile(target, "utf8")).split("\n");
  if (offset > lines.length) throw new ToolError(`offset ${offset} 超出文件行数（共 ${lines.length} 行）`);
  const selected = lines.slice(offset - 1, offset - 1 + limit);
  let text = truncateHead(selected.join("\n"), ctx.maxOutputBytes);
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
    const start = content.indexOf(edit.oldText);
    if (start < 0) throw new ToolError(`edits[${index}].oldText 在 ${pathValue} 中不存在`);
    if (content.indexOf(edit.oldText, start + edit.oldText.length) >= 0) {
      throw new ToolError(`edits[${index}].oldText 在 ${pathValue} 中不唯一`);
    }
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
  await writeFile(target, applyEdits(original, pathValue, edits), "utf8");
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
      const shown = truncateTailLines(combined, 2000, ctx.maxOutputBytes);
      let text = shown.length > 0 ? shown : "(no output)";
      if (shown !== combined) {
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

const TOOLS: Record<string, ToolFunction> = {
  read: readTool,
  bash: bashTool,
  edit: editTool,
  write: writeTool,
};

export function toolNames(): string[] {
  return Object.keys(TOOLS).sort();
}

export function toolSchemas(): Record<string, string> {
  return { ...TOOL_SCHEMAS };
}

/** 工具参数类型声明：供网页工具块按 schema 转 integer/array 等。 */
export function toolDefinitions(): ToolDefinition[] {
  return TOOL_DEFINITIONS;
}

export async function runTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext = DEFAULT_CONTEXT,
): Promise<string> {
  // 老项目工具名是 Bash / Read / Write / Edit，pi 是纯小写；大小写不敏感。
  const tool = TOOLS[name.toLowerCase()];
  if (!tool) throw new ToolError(`未知工具: ${name}（可用: ${toolNames().join(", ")}）`);
  return await tool(ctx, args);
}

export function makeToolRunner(ctx: ToolContext): ToolRunner {
  return (name, args) => runTool(name, args, ctx);
}
