/** 工具块解析：移植自 AIweb2mcp python-legacy/proxy/tool_format.py。 */
import { randomUUID } from "node:crypto";
import { ToolError } from "./errors.ts";

export interface ParsedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface OpenAiToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type ToolParameterType = "string" | "integer" | "number" | "boolean" | "array" | "object";

export interface ToolParameterProperty {
  type?: ToolParameterType;
  description?: string;
  /** array 的元素 schema（pi 的 edit 工具：edits = array of {oldText,newText}） */
  items?: ToolParameterProperty;
  /** object 的字段 schema */
  properties?: Record<string, ToolParameterProperty>;
  required?: string[];
  enum?: unknown[];
}

export interface ToolParameters {
  type?: "object";
  properties?: Record<string, ToolParameterProperty>;
  required?: string[];
}

export interface ToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters?: ToolParameters };
}

const TOOL_LINE_RE = /^(?:工具|Tool)\s+([A-Za-z0-9_-]{1,64})\s*$/;
const KV_RE = /^[ \t]*([A-Za-z_]\w*)[ \t]*=[ \t]*(.*)[ \t]*$/;

function parseKvLine(line: string): [string, string] | null {
  const match = KV_RE.exec(line);
  if (!match) return null;
  const key = match[1]!;
  let raw = match[2]!.trim();
  if (raw.length >= 2 && raw[0] === '"' && raw.at(-1) === '"') raw = raw.slice(1, -1);
  else if (raw.length >= 2 && raw[0] === '"' && !raw.slice(1).includes('"')) raw = raw.slice(1);
  return [key, raw];
}

function unescapeString(value: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < value.length) {
    if (value[i] === "\\" && i + 1 < value.length) {
      const ch = value[i + 1];
      if (ch === "n") out.push("\n");
      else if (ch === "t") out.push("\t");
      else if (ch === '"') out.push('"');
      else if (ch === "'") out.push("'");
      else if (ch === "\\") out.push("\\");
      else out.push(value[i]!, ch!);
      i += 2;
    } else {
      out.push(value[i]!);
      i += 1;
    }
  }
  return out.join("");
}

function findSchema(name: string, tools?: ToolDefinition[]): ToolDefinition | undefined {
  const lower = name.toLowerCase();
  return tools?.find((tool) => tool.function.name.toLowerCase() === lower);
}

/** 网页 markdown 排版会把直引号替换成弯引号（U+201C/201D），JSON 解析前必须还原。 */
function straightQuotes(value: string): string {
  return value.replace(/[\u201C\u201D\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'");
}

function coerceValue(value: string, type: ToolParameterType | undefined): unknown {
  if (type === "array" || type === "object") {
    // 先按原始 JSON 解析（保留字符串内 \n 等转义），失败再按旧文本协议反转义。
    for (const candidate of [value, straightQuotes(value), unescapeString(value)]) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (type === "array" ? Array.isArray(parsed) : (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))) {
          return parsed;
        }
      } catch {
        // 尝试下一个候选
      }
    }
    return straightQuotes(unescapeString(value));
  }
  // 网页排版会把直引号变成弯引号，写文件/传代码时会造成真实的数据损坏，统一还原。
  const text = straightQuotes(unescapeString(value));
  if (type === "integer") {
    const n = Number.parseInt(text, 10);
    return Number.isNaN(n) ? text : n;
  }
  if (type === "number") {
    const n = Number(text);
    return Number.isNaN(n) ? text : n;
  }
  if (type === "boolean") {
    if (text === "true") return true;
    if (text === "false") return false;
    return text;
  }
  return text;
}

function applyTypes(args: Record<string, string>, schema?: ToolDefinition): Record<string, unknown> {
  const props = schema?.function.parameters?.properties;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) out[key] = coerceValue(value, props?.[key]?.type);
  return out;
}

/** 从模型输出中切出 `工具 名称` + `key=value` 工具块，返回剩余正文与调用列表。 */
export function parseToolBlocks(text: string, tools?: ToolDefinition[]): { text: string; calls: ParsedToolCall[] } {
  if (!text) return { text: "", calls: [] };
  const lines = text.split("\n");
  const calls: ParsedToolCall[] = [];
  const content: string[] = [];
  let currentName: string | null = null;
  let currentKv: string[] = [];

  const commit = (): void => {
    if (currentName === null) return;
    const pairs: Record<string, string> = {};
    for (const line of currentKv) {
      const kv = parseKvLine(line);
      if (kv) pairs[kv[0]] = kv[1];
    }
    if (Object.keys(pairs).length > 0) {
      calls.push({ name: currentName, arguments: applyTypes(pairs, findSchema(currentName, tools)) });
    }
    currentName = null;
    currentKv = [];
  };

  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.replace(/\r$/, "");
    const fence = line.trim().startsWith("```");
    if (fence) {
      if (currentName !== null) commit();
      inFence = !inFence;
      content.push(line);
      continue;
    }
    if (inFence) {
      content.push(line);
      continue;
    }
    const toolMatch = TOOL_LINE_RE.exec(line);
    if (toolMatch) {
      commit();
      currentName = toolMatch[1]!;
      currentKv = [];
      continue;
    }
    if (currentName !== null) {
      if (parseKvLine(line)) {
        currentKv.push(line);
        continue;
      }
      if (line.trim() === "") {
        const next = (lines[i + 1] ?? "").replace(/\r$/, "");
        if (parseKvLine(next) || TOOL_LINE_RE.exec(next)) continue;
        commit();
      } else {
        commit();
      }
    }
    content.push(line);
  }
  commit();

  const remaining = content.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return { text: remaining, calls };
}

export function buildOpenAiToolCall(call: ParsedToolCall, id = `call_${randomUUID().replace(/-/g, "").slice(0, 24)}`): OpenAiToolCall {
  return {
    id,
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  };
}

export function parseOpenAiToolArguments(call: OpenAiToolCall): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(call.function.arguments || "{}");
  } catch (error) {
    throw new ToolError(`tool_call ${call.id} 参数不是合法 JSON: ${(error as Error).message}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ToolError(`tool_call ${call.id} 参数必须是 JSON 对象`);
  }
  return value as Record<string, unknown>;
}
