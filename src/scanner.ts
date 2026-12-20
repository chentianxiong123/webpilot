/** 扫描回复中的所有围栏代码块，只接受显式 webpilot 块或形态明确的任务 JSON。 */
import { ProtocolError } from "./errors.ts";
import { parseTaskText, type Task } from "./protocol.ts";

export interface ScanError {
  blockIndex: number;
  message: string;
}

export interface ScanReport {
  tasks: Task[];
  errors: ScanError[];
  ignoredBlocks: number;
}

interface Block {
  index: number;
  lang: string;
  body: string;
}

const FENCE_RE = /^```([^\r\n`]*)\r?\n([\s\S]*?)^```[ \t]*$/gm;

function normalizeLang(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^language-/, "")
    .replace(/\s+/g, "-");
}

export function extractFencedBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(text)) !== null) {
    blocks.push({
      index: blocks.length,
      lang: normalizeLang(match[1] ?? ""),
      body: (match[2] ?? "").trim(),
    });
  }
  return blocks;
}

function looksLikeTask(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    ((value as { kind?: unknown }).kind === "action" || (value as { kind?: unknown }).kind === "plan");
}

export function scanTasks(text: string): ScanReport {
  const tasks: Task[] = [];
  const errors: ScanError[] = [];
  let ignoredBlocks = 0;

  for (const block of extractFencedBlocks(text)) {
    if (!block.body) {
      ignoredBlocks += 1;
      continue;
    }
    if (block.lang === "webpilot-result" || block.lang === "agentresult" || block.lang === "json-result") {
      ignoredBlocks += 1;
      continue;
    }

    const explicit = block.lang === "webpilot" || block.lang === "webpilot-plan" || block.lang === "agentjob";
    let parsed: unknown;
    let parseError: string | null = null;
    try {
      parsed = JSON.parse(block.body);
    } catch (error) {
      parseError = (error as Error).message;
    }

    if (parseError !== null) {
      if (explicit) errors.push({ blockIndex: block.index, message: `JSON 解析失败: ${parseError}` });
      else ignoredBlocks += 1;
      continue;
    }
    if (!looksLikeTask(parsed)) {
      ignoredBlocks += 1;
      continue;
    }
    try {
      tasks.push(parseTaskText(block.body));
    } catch (error) {
      if (error instanceof ProtocolError) errors.push({ blockIndex: block.index, message: error.message });
      else throw error;
    }
  }

  return { tasks, errors, ignoredBlocks };
}
