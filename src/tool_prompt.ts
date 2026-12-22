/**
 * 工具说明注入：网页模型不知道 OpenAI 的 tools schema，必须用文本告诉它可用工具与
 * 输出格式（沿用 AIweb2mcp 的 `工具 名称` + `key=value` 行式协议，不自造协议词）。
 */
import type { ToolDefinition, ToolParameterProperty } from "./tool_format.ts";

const FORMAT_RULES = [
  "工具调用格式：",
  "- 每个工具调用以「工具 名称」开头，独占一行",
  "- 参数写成 key=value，一行一个，不要加引号",
  "- 参数值里的换行用 \\n 表示，不要输出真实换行符",
  '- 参数类型是 array 或 object 时，值必须写成单行 JSON：键和字符串都用双引号，不要用等号或省略引号',
  '  例：edits=[{"oldText":"foo","newText":"bar"}]', 
  "- 一次需要多个工具时依次列出，每个工具独立成块",
  "- 只调用工具时不要输出多余解释文字",
].join("\n");

const FORMAT_EXAMPLE = [
  "示例（普通参数）：",
  "工具 bash",
  "command=echo hello world",
  "",
  "示例（数组参数，必须是单行 JSON）：",
  "工具 edit",
  "path=/tmp/a.txt",
  'edits=[{"oldText":"foo","newText":"bar"}]',
].join("\n");

/** 参数说明：array/object 要写清元素字段，否则模型只会瞎猜 JSON 形状。 */
function describeProp(name: string, prop: ToolParameterProperty | undefined): string {
  const type = prop?.type ?? "string";
  const fields = prop?.items?.properties ? Object.keys(prop.items.properties) : Object.keys(prop?.properties ?? {});
  if (fields.length > 0 && (type === "array" || type === "object")) {
    return `${name} (${type}<{${fields.join(",")}}>)`;
  }
  return `${name} (${type})`;
}

function toolLines(tools: ToolDefinition[]): string[] {
  const lines = ["可用工具："];
  tools.forEach((tool, index) => {
    const fn = tool.function;
    const description = (fn.description ?? "").trim();
    lines.push("", `${index + 1}. ${fn.name}${description ? ` - ${description}` : ""}`);
    const props = fn.parameters?.properties ?? {};
    const names = Object.keys(props);
    if (names.length > 0) {
      lines.push(`   参数：${names.map((name) => describeProp(name, props[name])).join(", ")}`);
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
