/**
 * 工具说明注入：网页模型不知道 OpenAI 的 tools schema，必须用文本告诉它可用工具与
 * 输出格式（沿用 AIweb2mcp 的 `工具 名称` + `key=value` 行式协议，不自造协议词）。
 */
import type { ToolDefinition } from "./tool_format.ts";

const FORMAT_RULES = [
  "工具调用格式：",
  "- 每个工具调用以「工具 名称」开头，独占一行",
  "- 参数写成 key=value，一行一个，不要加引号",
  "- 参数值里的换行用 \\n 表示，不要输出真实换行符",
  "- 一次需要多个工具时依次列出，每个工具独立成块",
  "- 只调用工具时不要输出多余解释文字",
].join("\n");

const FORMAT_EXAMPLE = [
  "示例：",
  "工具 bash",
  "command=echo hello world",
].join("\n");

function toolLines(tools: ToolDefinition[]): string[] {
  const lines = ["可用工具："];
  tools.forEach((tool, index) => {
    const fn = tool.function;
    const description = (fn.description ?? "").trim();
    lines.push("", `${index + 1}. ${fn.name}${description ? ` - ${description}` : ""}`);
    const props = fn.parameters?.properties ?? {};
    const names = Object.keys(props);
    if (names.length > 0) {
      lines.push(`   参数：${names.map((name) => `${name} (${props[name]?.type ?? "string"})`).join(", ")}`);
    }
  });
  return lines;
}

/** 生成要前置给网页模型的工具说明；无工具时返回空串。 */
export function buildToolInstruction(tools: ToolDefinition[] | undefined): string {
  if (!tools || tools.length === 0) return "";
  const named = tools.filter((tool) => typeof tool?.function?.name === "string" && tool.function.name.trim());
  if (named.length === 0) return "";
  return [...toolLines(named), "", FORMAT_RULES, "", FORMAT_EXAMPLE].join("\n");
}
