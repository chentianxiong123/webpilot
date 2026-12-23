/** OpenAI 兼容 HTTP 入口：网页工具块 → assistant tool_calls 交给外部客户端执行。 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { RateLimitError, WebPilotError } from "./errors.ts";
import {
  assistantToolCallsMessage,
  contentToString,
  lastToolMessages,
  lastUserText,
  makeChatCompletion,
  makeOpenAiError,
  streamCompletionEvents,
  toSseEvent,
  type ChatCompletionRequest,
  type ChatMessage,
} from "./openai.ts";
import { buildOpenAiToolCall, parseToolBlocks, type ToolDefinition } from "./tool_format.ts";
import { buildFirstRoundPrompt, buildToolsMessage } from "./tool_prompt.ts";
import { estimateUsage, type UsageLedger } from "./usage.ts";

export interface ChatBackend {
  models(): string[];
  /** 发送文本到网页，返回原始回答；工具不在这里执行。 */
  ask(platform: string, text: string): Promise<{ answer: string; cid?: string; url?: string }>;
}

export interface ServerOptions {
  backend: ChatBackend;
  token?: string;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  /** 可选账本：每轮问答按字符估算 token 后累计到 state_dir/usage.json。 */
  usage?: UsageLedger;
}

const MAX_BODY = 1024 * 1024;


function toolNamesById(messages: ChatMessage[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      if (call?.id && call?.function?.name) map.set(call.id, call.function.name);
    }
  }
  return map;
}

/** 结果用 markdown 代码块包起来：站点 markdown 渲染会把普通文本里的缩进吃掉、把 ** 当强调、
 * 把直引号排成弯引号，原始输出必须放代码块里才不会被改写。内容自己带围栏时加长围栏。 */
function fenceOutput(content: string): string {
  const fence = content.includes("```") ? "````" : "```";
  return `${fence}\n${content.replace(/\n+$/, "")}\n${fence}`;
}

/**
 * 客户端回传的末尾 tool 消息，简单地回灌给网页模型：
 * 说清「哪个工具、结果是什么」，结果放代码块里防止被站点 markdown 改写，不加任何反复提示语。
 * 首轮带 tools 时由调用方走渐进式暴露，tool_choice=none 不注入。
 */
export function buildPagePrompt(
  messages: ChatMessage[],
  tools?: ToolDefinition[],
  toolChoice?: ChatCompletionRequest["tool_choice"],
): string {
  void tools;
  void toolChoice;
  const toolMessages = lastToolMessages(messages);
  if (toolMessages.length > 0) {
    const names = toolNamesById(messages);
    return toolMessages
      .map((message) => {
        const content = typeof message.content === "string" ? message.content : contentToString(message.content);
        const name = names.get(message.tool_call_id ?? "");
        const head = name ? `${name} 的结果：` : "一个工具的结果：";
        return `${head}\n\n${fenceOutput(content)}`;
      })
      .join("\n\n");
  }
  return lastUserText(messages);
}

export class OpenAiServer {
  private readonly opts: ServerOptions;
  private server = createServer((req, res) => void this.handle(req, res));

  constructor(opts: ServerOptions) {
    this.opts = opts;
  }

  async listen(): Promise<string> {
    const host = this.opts.host ?? "127.0.0.1";
    const port = this.opts.port ?? 0;
    await new Promise<void>((resolve) => this.server.listen(port, host, resolve));
    const address = this.server.address() as AddressInfo;
    return `http://${host}:${address.port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private checkAuth(req: IncomingMessage): boolean {
    if (!this.opts.token) return true;
    const auth = req.headers.authorization ?? "";
    return auth === `Bearer ${this.opts.token}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true });
      if (req.method === "GET" && url.pathname === "/v1/models") {
        if (!this.checkAuth(req)) return json(res, 401, makeOpenAiError("unauthorized"));
        return json(res, 200, {
          object: "list",
          data: this.opts.backend.models().map((id) => ({ id, object: "model", owned_by: "webpilot" })),
        });
      }
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return json(res, 404, makeOpenAiError("not found", "invalid_request_error"));
      }
      if (!this.checkAuth(req)) return json(res, 401, makeOpenAiError("unauthorized"));
      const raw = await readBody(req, this.opts.maxBodyBytes ?? MAX_BODY);
      let body: ChatCompletionRequest;
      try {
        body = JSON.parse(raw) as ChatCompletionRequest;
      } catch {
        return json(res, 400, makeOpenAiError("请求体不是合法 JSON"));
      }
      if (!body || !Array.isArray(body.messages)) return json(res, 400, makeOpenAiError("messages 必须是数组"));
      const platform = String(body.model ?? "");
      if (!this.opts.backend.models().includes(platform)) {
        return json(res, 404, makeOpenAiError(`未知模型: ${platform}`));
      }
      const messages = body.messages as ChatMessage[];
      const tools = selectTools(body);
      const toolMessages = lastToolMessages(messages);
      const pagePrompt = buildPagePrompt(messages, tools, body.tool_choice);
      if (toolMessages.length > 0 && !pagePrompt) {
        return json(res, 400, makeOpenAiError("tool 消息内容为空"));
      }
      if (toolMessages.length === 0 && !pagePrompt) {
        return json(res, 400, makeOpenAiError("缺少 user 消息"));
      }

      // 外部客户端（如 pi）执行工具；webpilot 只把网页输出转成 tool_calls。
      // 渐进式暴露：首轮工具存在时先发用户的话 + 身份/深度思考提示（不带工具），
      // 收到复述后再自动发第二轮工具清单（只认 markdown 代码块），取第二轮回答。
      const sent: string[] = [];
      let result;
      if (toolMessages.length === 0 && body.tool_choice !== "none" && tools && tools.length > 0) {
        const firstPrompt = buildFirstRoundPrompt(pagePrompt);
        sent.push(firstPrompt);
        await this.opts.backend.ask(platform, firstPrompt);
        const toolsMessage = buildToolsMessage(tools);
        if (!toolsMessage) {
          return json(res, 400, makeOpenAiError("tools 里没有可用的工具名"));
        }
        sent.push(toolsMessage);
        result = await this.opts.backend.ask(platform, toolsMessage);
      } else {
        sent.push(pagePrompt);
        result = await this.opts.backend.ask(platform, pagePrompt);
      }
      const parsed = parseToolBlocks(result.answer, tools);
      const toolCalls = parsed.calls.map((call) => buildOpenAiToolCall(call));
      if (body.tool_choice === "required" && toolCalls.length === 0) {
        // 不兜底、不重发：模型没给出工具调用就明确失败，让调用方看见。
        throw new WebPilotError("TOOL_CHOICE_REQUIRED", "tool_choice=required，但网页模型这一轮没有输出工具调用");
      }
      const message: ChatMessage = toolCalls.length > 0
        ? assistantToolCallsMessage(toolCalls, parsed.text || null)
        : { role: "assistant", content: parsed.text || null };
      const usage = estimateUsage(sent.join("\n\n"), result.answer);
      await this.opts.usage?.record(platform, usage);
      const response = makeChatCompletion(platform, message, undefined, usage);
      if (body.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          // 网页上游一次性答完再分块吐出，不是逐字流；用响应头把这点写明。
          "x-webpilot-stream": "synthetic",
        });
        for (const chunk of streamCompletionEvents(response, body.stream_options?.include_usage === true)) {
          res.write(toSseEvent(chunk));
        }
        res.write(toSseEvent("[DONE]"));
        res.end();
        return;
      }
      return json(res, 200, response);
    } catch (error) {
      const status = error instanceof RateLimitError ? 429 : error instanceof WebPilotError ? 400 : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) json(res, status, makeOpenAiError(message, status === 500 ? "server_error" : "invalid_request_error"));
      else res.end();
    }
  }
}

/**
 * tool_choice 语义：none 不发工具；指定函数时只暴露这一个工具；required 允许全部但必须有调用。
 * 指定了 tools 里不存在的函数名直接报错，不静默忽略。
 */
function selectTools(body: ChatCompletionRequest): ToolDefinition[] | undefined {
  const tools = Array.isArray(body.tools) ? body.tools : undefined;
  const choice = body.tool_choice;
  if (!choice || choice === "none" || choice === "auto" || choice === "required") return tools;
  const name = choice.function?.name;
  if (typeof name !== "string" || !name) throw new WebPilotError("BAD_TOOL_CHOICE", "tool_choice.function.name 必须是非空字符串");
  const picked = (tools ?? []).filter((tool) => tool?.function?.name === name);
  if (picked.length === 0) throw new WebPilotError("BAD_TOOL_CHOICE", `tool_choice 指定的工具不在 tools 里: ${name}`);
  return picked;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > max) throw new WebPilotError("REQUEST_TOO_LARGE", `请求体超过 ${max} 字节`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
