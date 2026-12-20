/** DAG 执行：依赖等待、并行、join、结果引用；不做语义判断。 */
import { PlanError, ToolError } from "./errors.ts";
import type { PlanNode, PlanTask, Task } from "./protocol.ts";
import { runTool, type ToolContext, type ToolRunner } from "./executor.ts";

export interface PlanRunOptions {
  concurrency?: number;
  execute?: ToolRunner;
  ctx?: ToolContext;
}

function resolveValue(value: unknown, results: Map<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{nodes\.([A-Za-z0-9_.-]+)\.result\}\}/g, (_all, id: string) => {
      const result = results.get(id);
      if (result === undefined) throw new PlanError(`结果引用不存在: nodes.${id}`);
      return result;
    });
  }
  if (Array.isArray(value)) return value.map((item) => resolveValue(item, results));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = resolveValue(item, results);
    }
    return out;
  }
  return value;
}

export async function executePlan(plan: PlanTask, options: PlanRunOptions = {}): Promise<Map<string, string>> {
  const concurrency = options.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new PlanError("concurrency 必须是正整数");
  const execute = options.execute ?? (options.ctx ? (name, args) => runTool(name, args, options.ctx) : runTool);

  const pending = new Map<string, PlanNode>(plan.nodes.map((node) => [node.id, node]));
  const results = new Map<string, string>();
  const running = new Set<Promise<void>>();
  let failure: Error | undefined;

  const ready = (): PlanNode[] =>
    [...pending.values()].filter((node) => (node.deps ?? []).every((dep) => results.has(dep)));

  while (pending.size > 0 || running.size > 0) {
    if (!failure) {
      for (const node of ready()) {
        if (running.size >= concurrency) break;
        pending.delete(node.id);
        const promise = (async () => {
          const args = resolveValue(node.args, results) as Record<string, unknown>;
          try {
            const result = await execute(node.tool, args);
            results.set(node.id, result);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failure = error instanceof ToolError ? error : new PlanError(`节点 ${node.id} 执行失败: ${message}`);
          }
        })().finally(() => running.delete(promise));
        running.add(promise);
      }
    }
    if (running.size === 0) break;
    await Promise.race(running);
  }

  if (failure) throw failure;
  if (pending.size > 0) throw new PlanError(`计划未能完成，剩余节点: ${[...pending.keys()].join(", ")}`);
  return results;
}

export async function executeTask(task: Task, options: PlanRunOptions = {}): Promise<Map<string, string>> {
  if (task.kind === "action") {
    const plan: PlanTask = {
      kind: "plan",
      id: task.id,
      nodes: [{ id: task.id, tool: task.tool, args: task.args }],
    };
    return await executePlan(plan, options);
  }
  return await executePlan(task, options);
}
