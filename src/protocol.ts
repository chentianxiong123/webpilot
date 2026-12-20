/** 单动作协议：{tool, args}。不发明 kind/id/deps/nodes。 */
import { ProtocolError } from "./errors.ts";

export interface Action {
  tool: string;
  args: Record<string, unknown>;
}

const TOOL_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_ARGS_BYTES = 256 * 1024;

function fail(message: string): never {
  throw new ProtocolError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseActionValue(value: unknown): Action {
  if (!isRecord(value)) fail("动作必须是 JSON 对象");
  for (const key of Object.keys(value)) {
    if (key !== "tool" && key !== "args") fail(`未知字段 "${key}"`);
  }
  const tool = value.tool;
  if (typeof tool !== "string" || !TOOL_RE.test(tool)) fail(`非法工具名: ${String(tool)}`);
  const args = value.args;
  if (!isRecord(args)) fail(`"args" 必须是对象`);
  if (Buffer.byteLength(JSON.stringify(args), "utf8") > MAX_ARGS_BYTES) {
    fail(`"args" 超过 ${MAX_ARGS_BYTES} 字节`);
  }
  return { tool, args };
}

export function parseActionText(text: string): Action {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ProtocolError(`JSON 解析失败: ${(error as Error).message}`);
  }
  return parseActionValue(value);
}
