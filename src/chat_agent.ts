/** 浏览器闭环：发用户任务 → 等回答 → 解析工具块 → 执行 → 回灌 → 继续。 */
import { SessionStateStore } from "./session_state.ts";
import { PlaywrightChatPage } from "./chatpage.ts";
import { buildOpenAiToolCall, parseOpenAiToolArguments, parseToolBlocks, type OpenAiToolCall } from "./tool_format.ts";
import { executeToolCalls, type ToolExecutionResult, type ToolExecutor } from "./tool_calls.ts";
import { WebPilotError } from "./errors.ts";
import { toolDefinitions } from "./executor.ts";

export interface ChatAgentOptions {
  execute: ToolExecutor;
  maxToolRounds?: number;
  state?: SessionStateStore;
}

export interface ChatAgentResult {
  answer: string;
  cid: string;
  url: string;
  tool_results: ToolExecutionResult[];
  rounds: number;
}

function buildToolResultMessage(results: ToolExecutionResult[]): string {
  if (results.length === 1) return results[0]!.content;
  return results
    .map((result, index) => `[工具结果 ${index + 1}/${results.length}] (id=${result.tool_call_id})\n${result.content}`)
    .join("\n\n");
}

export class ChatAgentLoop {
  private readonly page: PlaywrightChatPage;
  private readonly execute: ToolExecutor;
  private readonly maxToolRounds: number;
  private readonly state: SessionStateStore | null;

  constructor(page: PlaywrightChatPage, options: ChatAgentOptions) {
    if (!options.execute) throw new WebPilotError("CONFIG", "缺少工具执行器");
    this.page = page;
    this.execute = options.execute;
    this.maxToolRounds = options.maxToolRounds ?? 8;
    this.state = options.state ?? null;
  }

  async run(prompt: string): Promise<ChatAgentResult> {
    if (!prompt.trim()) throw new WebPilotError("INPUT", "任务提示不能为空");
    await this.page.waitReady();
    await this.page.send(prompt);
    let answer = await this.page.waitAnswer(prompt);
    const allResults: ToolExecutionResult[] = [];
    let rounds = 0;

    while (true) {
      const parsed = parseToolBlocks(answer, toolDefinitions());
      if (parsed.calls.length === 0) break;
      if (rounds >= this.maxToolRounds) {
        throw new WebPilotError("MAX_ROUNDS", `工具轮次超过上限 ${this.maxToolRounds}`);
      }
      const calls: OpenAiToolCall[] = parsed.calls.map((call) => buildOpenAiToolCall(call));
      const results = await executeToolCalls(calls, this.execute);
      allResults.push(...results);
      const message = buildToolResultMessage(results);
      await this.page.send(message);
      answer = await this.page.waitAnswer(message);
      rounds += 1;
    }

    const cid = await this.page.currentCid().catch(() => "");
    const result: ChatAgentResult = {
      answer,
      cid,
      url: this.page.page.url(),
      tool_results: allResults,
      rounds,
    };
    if (this.state && cid) {
      const previous = await this.state.load();
      await this.state.save({ cid, url: result.url, calls: (previous?.calls ?? 0) + 1 });
    }
    return result;
  }

  async resume(cid: string): Promise<void> {
    await this.page.resume(cid);
  }
}

export { parseOpenAiToolArguments };
