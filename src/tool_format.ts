/**
 * 工具块解析。
 *
 * 协议只有一种标记：markdown 代码块，语言标记写工具名。现在只暴露 bash，
 * 所以能被执行的只有 ```bash 块，块里就是命令本身：
 *
 * ```bash
 * npm test 2>&1 | tail -80
 * ```
 *
 * 判定严格：语言标记必须命中客户端声明的工具名（大小写不敏感）。
 * 带 `command` 参数的工具（现在只有 bash）**只收裸命令**，代码块里就是命令本身：
 *
 * ```bash
 * npm test 2>&1 | tail -80
 * ```
 *
 * JSON 参数对象（`{"command": "ls"}`）不收：那是被否掉的自造协议词，
 * 模型写成 JSON 就是跑偏，这一块原样留在正文里，不执行。
 * 其余语言标记也当普通代码块，留在正文里，不会被误当成工具调用。
 * ` ```json ` 里的老式外壳（`{"tool":"bash","arguments":{…}}`）**不收**：那是自造协议词。
 */
import { randomUUID } from "node:crypto";
import { ToolError } from "./errors.ts";
import { looksLikeInventedCall } from "./protocol_guard.ts";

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

const OPEN_FENCE_RE = /^[ \t]*(`{3,})[ \t]*([A-Za-z0-9_+.#-]*)[ \t]*$/;
const CLOSE_FENCE_RE = /^[ \t]*`{3,}[ \t]*$/;

/** 这一行是不是围栏（含开/收），是就返回反引号个数，不是返回 0。 */
function fenceLen(line: string): number {
  const match = /^[ \t]*(`{3,})[ \t]*[A-Za-z0-9_+.#-]*[ \t]*$/.exec(line.replace(/\r$/, ""));
  return match ? match[1]!.length : 0;
}

/** 网页 markdown 排版会把直引号替换成弯引号（U+201C/201D），解析 JSON 前必须还原。 */
export function straightQuotes(value: string): string {
  return value.replace(/[\u201C\u201D\u2033]/g, '"').replace(/[\u2018\u2019]/g, "'");
}

function findTool(name: string, tools?: ToolDefinition[]): ToolDefinition | undefined {
  const lower = name.toLowerCase();
  return tools?.find((tool) => typeof tool?.function?.name === "string" && tool.function.name.toLowerCase() === lower);
}

/** JSON 里的值已经带类型，这里只按 schema 补正模型常见的类型漂移（"20" → 20）。 */
function coerceJson(value: unknown, type: ToolParameterType | undefined): unknown {
  if (type === "integer" || type === "number") {
    if (typeof value === "string") {
      const n = Number(value.trim());
      if (value.trim() !== "" && !Number.isNaN(n)) return type === "integer" ? Math.trunc(n) : n;
    }
    return value;
  }
  if (type === "boolean") {
    if (typeof value === "string") {
      if (value === "true") return true;
      if (value === "false") return false;
    }
    return value;
  }
  if (type === "array" || type === "object") {
    if (typeof value === "string") {
      try {
        return JSON.parse(straightQuotes(value));
      } catch {
        return straightQuotes(value);
      }
    }
    return value;
  }
  return typeof value === "string" ? straightQuotes(value) : value;
}

/** 字符串值里出现未转义的直引号（例如写入的代码里带 "）时，补成 \\" 再解析。 */
function escapeInnerQuotes(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (ch !== '"') {
      out += ch;
      continue;
    }
    if (!inString) {
      inString = true;
      out += ch;
      continue;
    }
    let j = i + 1;
    while (j < text.length && /\s/.test(text[j]!)) j += 1;
    const next = text[j];
    if (next === undefined || next === "," || next === ":" || next === "}" || next === "]") {
      inString = false;
      out += ch;
    } else {
      out += '\\"';
    }
  }
  return out;
}

/** 把弯引号排版的 JSON 还原成可解析 JSON：字符串值里排成的引号要转义，不能当闭合。 */
function curlyAwareQuotes(text: string): string {
  let out = "";
  let inString = false;
  let isKeyString = false;
  const stack: string[] = [];
  let lastSig = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\") {
      out += ch + (text[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (!inString) {
      if (ch === "{" || ch === "[") {
        stack.push(ch);
        lastSig = ch;
        out += ch;
        continue;
      }
      if (ch === "}" || ch === "]") {
        stack.pop();
        lastSig = ch;
        out += ch;
        continue;
      }
      if (ch === '"' || ch === "\u201C") {
        inString = true;
        isKeyString = lastSig === "{" || (lastSig === "," && stack[stack.length - 1] === "{");
        out += '"';
        continue;
      }
      if (!/\s/.test(ch)) lastSig = ch;
      out += ch;
      continue;
    }
    const closeCandidate = ch === '"' || ch === "\u201D";
    if (!closeCandidate) {
      if (ch === "\u201C") out += '\\"';
      else out += ch;
      continue;
    }
    if (isKeyString) {
      inString = false;
      out += '"';
      lastSig = '"';
      continue;
    }
    let j = i + 1;
    while (j < text.length && /\s/.test(text[j]!)) j += 1;
    const next = text[j];
    if (next === undefined || next === "," || next === "}" || next === "]") {
      inString = false;
      out += '"';
      lastSig = '"';
    } else {
      out += '\\"';
    }
  }
  return out;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    try {
      return JSON.parse(curlyAwareQuotes(text));
    } catch {
      try {
        return JSON.parse(escapeInnerQuotes(straightQuotes(text)));
      } catch {
        return null;
      }
    }
  }
}

/**
 * 裸命令写法：代码块里直接是命令本身，不是 JSON。
 *
 * 为什么收：开场历史里的工具调用就是纯 bash（人写的那个样子），网页模型会跟着学。
 * 三道门，防止把「正文里讲解命令」的代码块当成调用去执行：
 * 1. 只给带 `command` 参数的工具（现在只有 bash）；
 * 2. 块不是 JSON 形状（以 `{` / `[` 开头的当 JSON 解析失败，不当命令）；
 * 3. 最后一个代码块之后没有正文（块后面还接着说话，就是在讲解）。
 * 误判的代价是执行错命令，漏判只是这一轮不调——所以宁可漏。
 */
function bareCommandArguments(body: string, tool: ToolDefinition): Record<string, unknown> | null {
  if (!tool.function.parameters?.properties?.command) return null;
  const command = body.trim();
  if (command === "") return null;
  if (command.startsWith("{") || command.startsWith("[")) return null;
  // 自造协议词（`工具 Bash` + `command=...`）不是命令，别拿去执行
  if (looksLikeInventedCall(command)) return null;
  return { command: straightQuotes(command) };
}

function parseArguments(body: string, tool: ToolDefinition): Record<string, unknown> | null {
  const raw = tryParseJson(body.trim());
  if (raw === null) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const props = tool.function.parameters?.properties ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) out[key] = coerceJson(value, props[key]?.type);
  return out;
}

/** 切出 markdown 代码块形式的工具调用，返回剩余正文与调用列表。 */
export function parseToolBlocks(text: string, tools?: ToolDefinition[]): { text: string; calls: ParsedToolCall[] } {
  if (!text) return { text: "", calls: [] };
  const lines = text.split("\n");
  // 裸命令一律收：曾经按「块后面还有正文就当讲解」拦过，真机结果是一半的轮次
  // 工具调用=0——模型习惯在命令后面补一句「请把这些输出发给我」「这样对吗？对的话我先跑」。
  // 漏判的代价是白丢一整轮（模型只能再喊一次），误判的代价是多跑一条命令。
  // 用户定的口径：里面有什么就执行什么。
  const calls: ParsedToolCall[] = [];
  const content: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const open = OPEN_FENCE_RE.exec(lines[i]!.replace(/\r$/, ""));
    if (!open) {
      content.push(lines[i]!);
      i += 1;
      continue;
    }
    const openLen = open[1]!.length;
    let close = i + 1;
    // 收尾围栏不能短于开启围栏：模型用 heredoc 写 markdown 文档时，
    // 正文里本来就有成对的 ```css / ```go，那些不是这一块的收尾。
    while (close < lines.length && fenceLen(lines[close]!) < openLen) close += 1;
    if (close >= lines.length) {
      // 没有闭合围栏：整段当正文，不当工具调用
      content.push(...lines.slice(i));
      break;
    }
    const info = (open[2] ?? "").toLowerCase();
    const tool = findTool(info, tools);
    const body = lines.slice(i + 1, close).map((line) => line.replace(/\r$/, "")).join("\n");
    if (tool) {
      // 带 command 的工具（bash）只认裸命令。JSON 参数对象**一律不收**——
      // 那是被否掉的「自造协议词」，模型写 JSON 就是跑偏，这一块原样留在正文里。
      const commandTool = Boolean(tool.function.parameters?.properties?.command);
      if (!commandTool) {
        const args = parseArguments(body, tool);
        if (args) {
          calls.push({ name: tool.function.name, arguments: args });
          i = close + 1;
          continue;
        }
      }
      const bare = bareCommandArguments(body, tool);
      if (bare) {
        calls.push({ name: tool.function.name, arguments: bare });
        i = close + 1;
        continue;
      }
    }
    content.push(...lines.slice(i, close + 1));
    i = close + 1;
  }
  return { text: content.join("\n").replace(/\n{3,}/g, "\n\n").trim(), calls };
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

