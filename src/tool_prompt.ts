/**
 * 提示词：全中文自然语言（指令性强没问题），不贴 schema、不贴 JSON 示例。
 *
 * 内容来自 pi 的系统提示词中文翻译（身份、四个工具的描述、规矩），但身份说成这个平台自己
 * 的助手，不出现 pi 字样，也不带 pi 自身的 docs / PI_* 环境变量那两条。
 * 唯一的标记是 markdown 代码块（语言标记 = 工具名，正文 = 参数 JSON）。
 */
import type { ToolDefinition, ToolParameterProperty } from "./tool_format.ts";

const TOOL_DESC_ZH: Record<string, string> = {
  read: "读取文件内容",
  bash: "在当前工作目录执行 shell 命令",
  edit: "对单个文件做精确文本替换",
  write: "写文件，不存在就新建，存在就覆盖",
};

const PARAM_DESC_ZH: Record<string, string> = {
  path: "文件路径",
  offset: "从第几行开始读，从 1 数",
  limit: "最多读多少行",
  command: "要执行的命令",
  timeout: "超时秒数",
  content: "文件内容",
  edits: "要替换的改动列表，每项有 oldText 原文和 newText 替换后的内容",
  oldText: "原文",
  newText: "替换后的内容",
};

function describeParam(name: string, prop: ToolParameterProperty | undefined, required: boolean): string {
  const need = required ? "必填" : "可选";
  const meaning = PARAM_DESC_ZH[name] ?? prop?.description ?? "";
  const desc = meaning ? `，${meaning}` : "";
  return `${name}（${need}${desc}）`;
}

function describeTool(tool: ToolDefinition): string {
  const fn = tool.function;
  const desc = TOOL_DESC_ZH[fn.name.toLowerCase()] ?? fn.description?.trim() ?? "";
  const required = new Set(fn.parameters?.required ?? []);
  const entries = Object.entries(fn.parameters?.properties ?? {});
  const head = desc ? `${fn.name}：${desc}。` : `${fn.name} 这个工具可以用。`;
  if (entries.length === 0) return head;
  const params = entries.map(([name, prop]) => describeParam(name, prop, required.has(name)));
  return `${head}参数有 ${params.join("、")}。`;
}

/**
 * 首轮只给身份 + 深度思考 + 无工具（对齐 dsh 极简模式：一句话 persona，不堆规则/环境）。
 */
export function buildIdentityPrompt(): string {
  return [
    "你是一个乐于助人的软件工程助手。",
    "",
    "先在心里把任务想清楚：用户到底想要什么、还缺哪些信息、打算分几步做、做完怎么验证。想清楚再开口，不要把思考过程写出来，也不要编造你没看到的结果。",
    "",
    "这一轮还没有给你工具。先简短复述你理解的任务，并说明下一轮需要哪些工具；下一轮把工具给你。",
  ].join("\n");
}

/** 首轮发给网页的内容：用户的话在前（平台标题取用户的话，每次不一样），身份提示在后。 */
export function buildFirstRoundPrompt(userText: string): string {
  return `${userText}\n\n${buildIdentityPrompt()}`;
}

/**
 * 硬编码的 bash-only 工具说明（写死，不走 schema 生成）。
 * 理由：dsh 极简模式基本只有 bash 一个工具；bash 能读能写能改能查，网页模型对 bash 最熟，
 * 一个参数 command 最不容易出错。read/edit/write/技能文件/MCP 都不单独暴露，靠 bash 自己搞定。
 */
export const BASH_TOOL_PROMPT = [
  "现在把工具给你。你只有一个工具 bash：在当前工作目录执行 shell 命令，参数有 command（必填，要执行的命令）、timeout（可选，超时秒数）。",
  "",
  "读写文件、改文件、搜索文件、跑命令都用 bash 来做。",
  "",
  "调用工具只有一种写法，别的写法一律不算：直接输出 markdown 代码块，把三个反引号后面的语言标记写成 bash，代码块里面只放一行 JSON 参数对象，键是 command。不要把工具名写进 JSON 里，不要用 json 当语言标记，不要在代码块外面写解释。一次要用多个命令就写成一条命令（用 && 或 ; 连起来），同一条回复里只写一个 bash 代码块。",
].join("\n");

function hasBash(tools: ToolDefinition[] | undefined): boolean {
  return (tools ?? []).some((tool) => typeof tool?.function?.name === "string" && tool.function.name.toLowerCase() === "bash");
}

/** 第二轮：工具说明 + 强约束的调用格式。 */
export function buildToolsMessage(tools: ToolDefinition[] | undefined): string {
  const instruction = buildToolInstruction(tools);
  if (!instruction) return "";
  return `${instruction}\n\n现在开始处理上面的任务。`;
}

/**
 * 第二轮的工具说明：有 bash 就用写死的 bash-only 说明；
 * 客户端没给 bash 才退回按 schema 生成（保持可用，不静默失效）。
 */
export function buildToolInstruction(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  if (hasBash(tools)) return BASH_TOOL_PROMPT;
  const named = tools.filter((tool) => typeof tool?.function?.name === "string" && tool.function.name.trim());
  if (named.length === 0) return "";
  return [
    "现在把工具给你。你只能通过下面这些工具来读文件、执行命令、修改文件：",
    "",
    named.map((tool) => describeTool(tool)).join("\n"),
    "",
    "调用工具只有一种写法，别的写法一律不算：直接输出 markdown 代码块，把三个反引号后面的语言标记写成工具名，代码块里面只放一行 JSON 参数对象（键是参数名）。不要把工具名写进 JSON 里，不要用 json 当语言标记，不要在代码块外面写解释。一次要用多个工具就写多个代码块，同一条回复里不要重复调用同一个工具。",
  ].join("\n");
}
