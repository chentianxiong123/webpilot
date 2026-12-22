/**
 * 提示词：对齐 dsh 极简模式与 pi 的写法——句子短、语气平、不堆规则、不反复强调。
 * 全中文；唯一的标记是 markdown 代码块（语言标记 = 工具名，正文 = 参数 JSON）。
 */
import type { ToolDefinition } from "./tool_format.ts";

/** 首轮：一句话身份 + 想清楚 + 本轮无工具。 */
export function buildIdentityPrompt(): string {
  return [
    "你是一个乐于助人的软件工程助手。",
    "",
    "回答前先想清楚：用户想要什么、还缺什么信息、打算分几步做、怎么验证。想清楚再回答，不要把思考过程写出来。",
    "",
    "这一轮还没有工具。先简短复述你理解的任务，下一轮把工具给你。",
  ].join("\n");
}

/** 首轮发给网页的内容：用户的话在前（平台标题取用户的话，每次不一样），身份提示在后。 */
export function buildFirstRoundPrompt(userText: string): string {
  return `${userText}\n\n${buildIdentityPrompt()}`;
}

/** 写死的 bash-only 说明。 */
export const BASH_TOOL_PROMPT = [
  "现在把工具给你。",
  "",
  "bash：在当前工作目录执行 shell 命令。参数有 command（要执行的命令）和 timeout（超时秒数）。读写文件、搜索文件都用 bash 做。",
  "",
  "要调用 bash，就输出一个 markdown 代码块，语言标记写 bash，代码块里放一行 JSON 参数对象。",
].join("\n");

function hasBash(tools: ToolDefinition[] | undefined): boolean {
  return (tools ?? []).some((tool) => typeof tool?.function?.name === "string" && tool.function.name.toLowerCase() === "bash");
}

/** 第二轮：工具说明。有 bash 就发写死的 bash-only 说明；没有才按 schema 生成。 */
export function buildToolsMessage(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  if (hasBash(tools)) return `${BASH_TOOL_PROMPT}\n\n现在开始处理上面的任务。`;
  const named = tools.filter((tool) => typeof tool?.function?.name === "string" && tool.function.name.trim());
  if (named.length === 0) return "";
  const lines = named.map((tool) => {
    const fn = tool.function;
    const params = Object.keys(fn.parameters?.properties ?? {});
    return `${fn.name}：${(fn.description ?? "").trim()}${params.length > 0 ? ` 参数有 ${params.join("、")}。` : ""}`;
  });
  return [
    "现在把工具给你。",
    "",
    ...lines,
    "",
    "要调用工具，就输出一个 markdown 代码块，语言标记写工具名，代码块里放一行 JSON 参数对象。",
    "",
    "现在开始处理上面的任务。",
  ].join("\n");
}

/** 兼容旧调用点：返回第二轮的工具说明（无「现在开始」尾巴）。 */
export function buildToolInstruction(tools: ToolDefinition[] | undefined): string {
  const full = buildToolsMessage(tools);
  return full.replace(/\n\n现在开始处理上面的任务。$/, "");
}
