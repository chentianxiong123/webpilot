/**
 * 工具说明：全中文自然语言，不贴 schema、不贴 JSON 示例。
 *
 * 唯一的标记是 markdown 代码块（语言标记 = 工具名，正文 = 参数）。工具名与参数名保留
 * 客户端 schema 原名（read/bash/edit/write、path/command/edits…），其余解释一律中文。
 */
import type { ToolDefinition, ToolParameterProperty } from "./tool_format.ts";

const TOOL_DESC_ZH: Record<string, string> = {
  read: "读取文件内容",
  bash: "在当前工作目录执行 shell 命令",
  edit: "对文件做精确文本替换",
  write: "写文件，不存在就新建，存在就覆盖",
};

const PARAM_DESC_ZH: Record<string, string> = {
  path: "文件路径",
  offset: "从第几行开始读，从 1 数",
  limit: "最多读多少行",
  command: "要执行的命令",
  timeout: "超时秒数",
  content: "文件内容",
  edits: "要替换的改动列表，每项有 oldText（原文）和 newText（替换后的内容）",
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
 * 首轮身份 + 深度思考提示（模板来自 pi 的 system prompt，但身份说成这个平台自己的助手，
 * 绝不出现 pi 字样）。首轮不带工具：先让模型想清楚、复述任务，下一轮才给工具。
 */
export function buildIdentityPrompt(): string {
  return [
    "你是这个平台上的编程助手，帮用户检查文件、执行命令、修改代码。",
    "",
    "回答之前先在心里认真想清楚：用户真正想要什么、需要先了解哪些信息、打算分几步做、做完怎么验证。想清楚再说话，不要把思考过程写出来，也不要编造你没看到的结果。",
    "",
    "这一轮还没有给你工具。先简短复述你理解的任务，并说明接下来需要什么工具；下一轮会把可用的工具给你。",
  ].join("\n");
}

/** 首轮发给网页的内容：用户的话在前（平台标题取用户的话，每次不一样），身份提示在后。 */
export function buildFirstRoundPrompt(userText: string): string {
  return `${userText}\n\n${buildIdentityPrompt()}`;
}

/** 第二轮：工具清单 + 强调只认 markdown 代码块。 */
export function buildToolsMessage(tools: ToolDefinition[] | undefined): string {
  const instruction = buildToolInstruction(tools);
  if (!instruction) return "";
  return `${instruction}\n\n现在开始处理上面的任务。记住：只认 markdown 代码块这一种写法。`;
}

/** 生成要前置给网页模型的中文工具说明；无工具时返回空串。 */
export function buildToolInstruction(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  const named = tools.filter((tool) => typeof tool?.function?.name === "string" && tool.function.name.trim());
  if (named.length === 0) return "";
  return [
    "你是一个 coding assistant，正在通过网页帮用户处理他电脑上的文件。你看不到他的电脑，只能通过下面这些工具来读文件、执行命令、改文件：",
    "",
    named.map((tool) => describeTool(tool)).join("\n"),
    "",
    "要调用工具时，直接输出 markdown 代码块，不要把工具名写进 JSON 里：把三个反引号后面的语言标记写成工具名（三个反引号后面紧跟工具名，比如 read），代码块里面只放参数，参数是一个 JSON 对象（键是参数名，整个参数对象写在一行里；字符串里的换行写成反斜杠加 n 的转义，不要直接敲回车；字符串里的双引号用反斜杠转义）。不要输出语言标记为 json 的代码块。",
    "一次任务需要多个工具时，把所有工具的代码块都写出来，不要只写一个，也不要在同一条回复里重复调用同一个工具。只调用工具时不要输出解释文字。",
    "我会把每个工具的执行结果发给你，你看完再决定继续调用工具还是直接回答。",
  ].join("\n");
}
