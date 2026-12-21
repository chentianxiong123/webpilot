/** OpenAI 兼容 HTTP 入口：/v1/models、/v1/chat/completions（含 SSE）。 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { RateLimitError, WebPilotError } from "./errors.ts";
import {
  contentToString,
  lastUserText,
  makeChatCompletion,
  makeOpenAiError,
  streamCompletionEvents,
  toSseEvent,
  type ChatCompletionRequest,
  type ChatMessage,
} from "./openai.ts";
import type { ChatAgentResult } from "./chat_agent.ts";

export interface ChatBackend {
  models(): string[];
  prompt(platform: string, text: string): Promise<ChatAgentResult>;
}

export interface ServerOptions {
  backend: ChatBackend;
  token?: string;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
}

const MAX_BODY = 1024 * 1024;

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
      const prompt = lastUserText(body.messages as ChatMessage[]);
      if (!prompt) return json(res, 400, makeOpenAiError("缺少 user 消息"));

      const result = await this.opts.backend.prompt(platform, prompt);
      const message: ChatMessage = { role: "assistant", content: result.answer };
      const response = makeChatCompletion(platform, message, "stop", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      if (body.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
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

export { contentToString };
