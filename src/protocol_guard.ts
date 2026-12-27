/**
 * 模型跑偏的迹象。
 *
 * 我们的协议只有一种：markdown 代码块 + 语言标记写工具名。网页模型偶尔会自己发明一套
 * （`<tool_call>{"name":...}</tool_call>`、`<function_call>`、`tool_use` 之类），
 * 那是训练数据里别人家的格式。这种时候**不要**把它当正文塞回客户端——客户端会看到满屏
 * 假工具调用，而真正的工具一个也没执行。宁可明确失败，也不让这种回答过去。
 *
 * 只认「明显是工具调用语法」的标记，避免把正常讨论（比如讲解某个格式）也判成跑偏。
 */
const FOREIGN_MARKERS: Array<{ name: string; pattern: RegExp }> = [
  { name: "<tool_call> / </tool_call>", pattern: /<\/?tool_call\b/i },
  { name: "<function_call> / </function_call>", pattern: /<\/?function_call\b/i },
  { name: "<tool_use> / </tool_use>", pattern: /<\/?tool_use\b/i },
  { name: "<|tool_call|>", pattern: /<\|tool_call\|>/i },
  { name: "antml:invoke", pattern: /antml:invoke/i },
  { name: "<|python_tag|>", pattern: /<\|python_tag\|>/i },
  { name: '"tool_calls": [...]', pattern: /"tool_calls"\s*:\s*\[/i },
  { name: "<function=...>", pattern: /<function\s*=\s*[A-Za-z0-9_.-]+\s*>/i },
];

/** 回答里出现的第一种「外来的工具调用语法」；没有就返回 null。 */
export function findForeignToolCall(text: string): string | null {
  if (!text) return null;
  for (const marker of FOREIGN_MARKERS) {
    if (marker.pattern.test(text)) return marker.name;
  }
  return null;
}

/**
 * 代码块里写的是「自造协议词」而不是命令：`工具 Bash` 一行 + `command=...` 一行。
 *
 * 这是我们早就否决过的写法（用户明确禁止自造协议词）。裸命令判定必须放过这种块——
 * 否则 `工具 Bash\ncommand=rm -rf /` 会被当成一条真命令去执行。
 *
 * 判据取窄：**每一行**都是这种键值/工具名形状才算。真命令里偶然出现一行 `command: x`
 * （比如用 heredoc 写文档）不会命中。
 */
const INVENTED_LINE = /^\s*(工具|工具调用|tool|tool_call|command|args|arguments|参数|命令)\s*[:：=]\s*\S/i;
const INVENTED_TOOL_LINE = /^\s*(工具|tool)\s+[A-Za-z_][\w.-]*\s*$/i;

export function looksLikeInventedCall(body: string): boolean {
  const lines = body.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (lines.length === 0 || lines.length > 4) return false;
  return lines.every((line) => INVENTED_LINE.test(line) || INVENTED_TOOL_LINE.test(line));
}
