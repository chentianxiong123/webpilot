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
