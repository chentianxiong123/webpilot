/**
 * 提示词：对齐 dsh 极简模式与 pi 的写法——句子短、语气平、不堆规则、不反复强调。
 * 全中文；唯一的标记是 markdown 代码块（语言标记 = 工具名，正文 = 命令本身）。
 */
import type { ToolDefinition } from "./tool_format.ts";

/** 身份提示：一句话身份。用「你帮我忙」——不端着，也不写「乐于助人的助手」。 */
export function buildIdentityPrompt(): string {
  return "你帮我忙。";
}

/** 首轮发给网页的内容：用户的话 + 身份提示（+ 工具说明，合并成一轮发）。 */
export function buildFirstRoundPrompt(userText: string, tools?: ToolDefinition[]): string {
  const parts = [userText, "", buildIdentityPrompt()];
  const toolsMessage = tools && tools.length > 0 ? buildToolsMessage(tools) : "";
  if (toolsMessage) parts.push("", toolsMessage);
  return parts.join("\n");
}

/**
 * 换会话时的开场：摘要 + 最近对话文本（我/AI 的话 + 工具调用命令本身，不带工具结果）。
 * 为什么不单独发一轮：单独发的话网页模型会把它当成一个请求去执行（摘要里写着「下一步：…」），
 * 答出来的全是废的；拼在一起它就只是上下文。
 *
 * 最后一条「我：」就是当前这一句，不再另加「用户的话：」标记。
 */
export function buildHandoverPrompt(summary: string, transcript: string): string {
  const parts = ["接着上面这段继续做。", "", summary];
  if (transcript.trim() !== "") parts.push("", transcript.trim());
  return parts.join("\n");
}

/**
 * 写死的 bash-only 说明。用用户接话的口吻写：第二句是接着 AI「需要工具」那句往下聊，
 * 不是凭空插进来的系统提示，这样整段对话里每条都是人在说话。
 *
 * 代码块里写**命令本身**，不是 JSON。bash 只有一个 command，没有第二个参数：
 * 要封顶就写 shell 原生的 `timeout 300 <命令>`。
 */
export const BASH_TOOL_PROMPT = [
  "好的，给你工具：bash 是在当前工作目录执行 shell 命令的。",
  "读写文件、搜索文件、执行命令都用 bash 做。",
  "",
  "要调用 bash 就直接输出 markdown 代码块，语言标记写 bash，代码块里写要执行的命令；一次要做几件事，就写几个 bash 代码块，或者把命令用 && 连起来。按刚才的任务继续。",
].join("\n");

/**
 * 模型自己发明工具调用语法时，往网页里发的一句纠正。
 * 用人的口吻接着聊：只说「我这里读不到、按这个写」，不训话、不列规则。
 */
export const PROTOCOL_CORRECTION = [
  "别用 <tool_call> 这种写法，我这里读不到。",
  "",
  "要调用工具就直接输出 markdown 代码块，语言标记写 bash，代码块里写要执行的命令。按刚才的任务继续。",
].join("\n");

function hasBash(tools: ToolDefinition[] | undefined): boolean {
  return (tools ?? []).some((tool) => typeof tool?.function?.name === "string" && tool.function.name.toLowerCase() === "bash");
}

/** 第二轮：工具说明。有 bash 就发写死的 bash-only 说明；没有才按 schema 生成。 */
export function buildToolsMessage(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  if (hasBash(tools)) return BASH_TOOL_PROMPT;
  const named = tools.filter((tool) => typeof tool?.function?.name === "string" && tool.function.name.trim());
  if (named.length === 0) return "";
  const lines = named.map((tool) => {
    const fn = tool.function;
    const params = Object.keys(fn.parameters?.properties ?? {});
    return `${fn.name}：${(fn.description ?? "").trim()}${params.length > 0 ? ` 参数有 ${params.join("、")}。` : ""}`;
  });
  return [
    "好的，给你工具：",
    "",
    ...lines,
    "",
    "要调用工具就直接输出 markdown 代码块，语言标记写工具名，代码块里放一行 JSON 参数对象。按刚才的任务继续。",
  ].join("\n");
}

/** 别名：返回第二轮的工具说明。 */
export function buildToolInstruction(tools: ToolDefinition[] | undefined): string {
  return buildToolsMessage(tools);
}
