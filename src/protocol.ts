/** 严格 JSON 动作/计划协议。未知字段、未知依赖、环、重复 id 一律拒绝。 */
import { PlanError, ProtocolError } from "./errors.ts";

export interface ActionTask {
  kind: "action";
  id: string;
  tool: string;
  args: Record<string, unknown>;
  deps?: string[];
}

export interface PlanNode {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  deps?: string[];
}

export interface PlanTask {
  kind: "plan";
  id: string;
  nodes: PlanNode[];
}

export type Task = ActionTask | PlanTask;

const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const TOOL_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const MAX_NODES = 200;
const MAX_ARGS_BYTES = 256 * 1024;

function fail(where: string, message: string): never {
  throw new ProtocolError(`${where}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(where, `未知字段 "${key}"`);
  }
}

function requireString(obj: Record<string, unknown>, key: string, where: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim() === "") fail(where, `"${key}" 必须是非空字符串`);
  return value;
}

function parseDeps(value: unknown, where: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_NODES) fail(where, `"deps" 必须是不超过 ${MAX_NODES} 项的数组`);
  const deps: string[] = [];
  const seen = new Set<string>();
  for (const dep of value) {
    if (typeof dep !== "string" || !ID_RE.test(dep)) fail(where, `非法依赖 id: ${String(dep)}`);
    if (seen.has(dep)) fail(where, `重复依赖 id: ${dep}`);
    seen.add(dep);
    deps.push(dep);
  }
  return deps;
}

function parseArgs(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) fail(where, `"args" 必须是对象`);
  const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
  if (bytes > MAX_ARGS_BYTES) fail(where, `"args" 超过 ${MAX_ARGS_BYTES} 字节`);
  return value;
}

function parseNode(value: unknown, where: string): PlanNode {
  if (!isRecord(value)) fail(where, "节点必须是对象");
  onlyKeys(value, ["id", "tool", "args", "deps"], where);
  const id = requireString(value, "id", where);
  if (!ID_RE.test(id)) fail(where, `非法 id: ${id}`);
  const tool = requireString(value, "tool", where);
  if (!TOOL_RE.test(tool)) fail(where, `非法工具名: ${tool}`);
  const args = parseArgs(value.args, `${where}.args`);
  const deps = parseDeps(value.deps, `${where}.deps`);
  const node: PlanNode = { id, tool, args };
  if (deps) node.deps = deps;
  return node;
}

function validatePlanGraph(nodes: PlanNode[], where: string): void {
  const ids = new Set<string>();
  for (const node of nodes) {
    if (ids.has(node.id)) fail(where, `重复节点 id: ${node.id}`);
    ids.add(node.id);
  }
  for (const node of nodes) {
    for (const dep of node.deps ?? []) {
      if (!ids.has(dep)) fail(where, `节点 ${node.id} 依赖不存在的节点: ${dep}`);
      if (dep === node.id) fail(where, `节点 ${node.id} 不能依赖自身`);
    }
  }
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const node of nodes) {
    indegree.set(node.id, node.deps?.length ?? 0);
    for (const dep of node.deps ?? []) {
      const list = children.get(dep) ?? [];
      list.push(node.id);
      children.set(dep, list);
    }
  }
  const queue = [...indegree.entries()].filter(([, n]) => n === 0).map(([id]) => id);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    visited += 1;
    for (const child of children.get(id) ?? []) {
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }
  if (visited !== nodes.length) throw new PlanError(`${where}: 依赖图存在环`);
}

export function parseTaskValue(value: unknown): Task {
  if (!isRecord(value)) throw new ProtocolError("任务必须是 JSON 对象");
  const kind = value.kind;
  if (kind === "action") {
    onlyKeys(value, ["kind", "id", "tool", "args", "deps"], "action");
    const id = requireString(value, "id", "action");
    if (!ID_RE.test(id)) fail("action", `非法 id: ${id}`);
    const tool = requireString(value, "tool", "action");
    if (!TOOL_RE.test(tool)) fail("action", `非法工具名: ${tool}`);
    const args = parseArgs(value.args, "action.args");
    const deps = parseDeps(value.deps, "action.deps");
    if (deps && deps.length > 0) fail("action", "顶层 action 不能有 deps，请使用 plan");
    const task: ActionTask = { kind: "action", id, tool, args };
    return task;
  }
  if (kind === "plan") {
    onlyKeys(value, ["kind", "id", "nodes"], "plan");
    const id = requireString(value, "id", "plan");
    if (!ID_RE.test(id)) fail("plan", `非法 id: ${id}`);
    const rawNodes = value.nodes;
    if (!Array.isArray(rawNodes) || rawNodes.length === 0) fail("plan", `"nodes" 必须是非空数组`);
    if (rawNodes.length > MAX_NODES) fail("plan", `节点数超过 ${MAX_NODES}`);
    const nodes = rawNodes.map((node, index) => parseNode(node, `plan.nodes[${index}]`));
    validatePlanGraph(nodes, "plan");
    return { kind: "plan", id, nodes };
  }
  throw new ProtocolError(`未知 kind: ${String(kind)}（只支持 action / plan）`);
}

export function parseTaskText(text: string): Task {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ProtocolError(`JSON 解析失败: ${(error as Error).message}`);
  }
  return parseTaskValue(value);
}
