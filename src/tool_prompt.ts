/**
 * 提示词：全中文自然语言（指令性强没问题），不贴 schema、不贴 JSON 示例。
 *
 * 内容来自 pi 的系统提示词中文翻译（身份、四个工具的描述、规矩），但身份说成这个平台自己
 * 的助手，不出现 pi 字样，也不带 pi 自身的 docs / PI_* 环境变量那两条。
 * 唯一的标记是 markdown 代码块（语言标记 = 工具名，正文 = 参数 JSON）。
 */
import type { ToolDefinition, ToolParameterProperty } from "./tool_format.ts";

const TOOL_DESC_ZH: Record<string, string> = {
  read:
    "读取文件内容，支持文本和图片；文本输出最多 2000 行或 50KB，先碰到哪个算哪个截断。大文件用 offset/limit 分段读，没读完就继续带着 offset 往下读",
  bash:
    "在当前工作目录执行 bash 命令，返回标准输出和标准错误。输出最多保留最后 2000 行或 50KB，被截断时完整输出会存到临时文件里",
  edit:
    "对单个文件做精确文本替换。每条改动的原文必须在原文件里唯一匹配、各条之间不能重叠；同一块或相邻的改动合成一条，不要为了连接远处的改动带上大段没变的文字",
  write: "写文件，不存在就新建（会自动创建父目录），已存在就覆盖",
};

const PARAM_DESC_ZH: Record<string, string> = {
  path: "文件路径",
  offset: "从第几行开始读，从 1 数",
  limit: "最多读多少行",
  command: "要执行的命令",
  timeout: "超时秒数",
  content: "文件内容",
  edits: "改动列表，每项有 oldText 原文和 newText 替换后的内容",
  oldText: "原文",
  newText: "替换后的内容",
};

/** pi 的 rules 翻译（去掉 pi 自身那两条：PI_* 环境变量、pi 的 docs 索引）。 */
const RULES_ZH = [
  "干活时守这些规矩：",
  "- 用 bash 做文件查找这类操作（ls、rg、find 都行）",
  "- 看文件用 read，不要用 cat 或 sed",
  "- 改文件用 edit 做定点替换；同一个文件有多处要改，合成一次调用",
  "- 每条原文必须在原文件里唯一匹配，各条之间不能重叠；匹配文本尽量短；相邻的改动合成一条；不要为了连接两处隔很远的改动而带上一大段没变的文字",
  "- write 只用来建新文件或整体重写",
  "- 回答简洁一点，处理文件时把文件路径写清楚",
];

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
 * 首轮身份 + 规矩 + 深度思考提示。首轮不带工具：先让模型想清楚、复述任务，下一轮才给工具。
 * cwd 来自客户端 system 消息里的 <cwd>…</cwd>，读不到就不写这一句。
 */
export function buildIdentityPrompt(cwd?: string): string {
  const lines = ["你是一个编程助手，在这个平台上帮用户检查文件、执行命令、修改代码。"];
  if (cwd && cwd.trim()) lines.push(`当前工作目录是 ${cwd.trim()}。`);
  lines.push(
    "",
    ...RULES_ZH,
    "",
    "回答之前先在心里想清楚：用户到底想要什么、还缺哪些信息、打算分几步做、做完怎么验证。想清楚再开口，不要把思考过程写出来，也不要编造你没看到的结果。",
    "",
    "这一轮还没把工具给你。先简短复述你理解的任务，并说明接下来需要哪些工具；下一轮就把工具给你。",
  );
  return lines.join("\n");
}

/** 首轮发给网页的内容：用户的话在前（平台标题取用户的话，每次不一样），身份提示在后。 */
export function buildFirstRoundPrompt(userText: string, cwd?: string): string {
  return `${userText}\n\n${buildIdentityPrompt(cwd)}`;
}

/** 第二轮：工具清单 + 强调只认 markdown 代码块。 */
export function buildToolsMessage(tools: ToolDefinition[] | undefined): string {
  const instruction = buildToolInstruction(tools);
  if (!instruction) return "";
  return `${instruction}\n\n现在开始处理上面的任务。记住：只认 markdown 代码块这一种写法。`;
}

/** 第二轮的工具清单；无工具时返回空串。 */
export function buildToolInstruction(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  const named = tools.filter((tool) => typeof tool?.function?.name === "string" && tool.function.name.trim());
  if (named.length === 0) return "";
  return [
    "现在把可用的工具告诉你。你只能通过下面这些工具来读文件、执行命令、修改文件：",
    "",
    named.map((tool) => describeTool(tool)).join("\n"),
    "",
    "要调用工具时，直接输出 markdown 代码块，不要把工具名写进 JSON 里：把三个反引号后面的语言标记写成工具名（三个反引号后面紧跟工具名，比如 read），代码块里面只放参数，参数是一个 JSON 对象（键是参数名，整个参数对象写在一行里；字符串里的换行写成反斜杠加 n 的转义，不要直接敲回车；字符串里的双引号用反斜杠转义）。不要输出语言标记为 json 的代码块。",
    "一次任务需要多个工具时，把所有工具的代码块都写出来，不要只写一个，也不要在同一条回复里重复调用同一个工具。只调用工具时不要输出解释文字。",
    "我会把每个工具的执行结果发给你，你看完再决定继续调用工具还是直接回答。",
  ].join("\n");
}
