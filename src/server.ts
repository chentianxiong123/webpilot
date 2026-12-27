/** OpenAI 兼容 HTTP 入口：网页工具块 → assistant tool_calls 交给外部客户端执行。 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { BrowserError, CaptchaError, LoginExpiredError, RateLimitError, SelectorError, SessionLostError, UploadError, WebPilotError } from "./errors.ts";
import {
  assistantToolCallsMessage,
  contentToString,
  lastToolMessages,
  lastUserText,
  makeChatCompletion,
  type ChatCompletionChunk,
  makeOpenAiError,
  streamCompletionEvents,
  toSseEvent,
  toSseRawEvent,
  type ChatCompletionRequest,
  type ChatMessage,
} from "./openai.ts";
import { buildOpenAiToolCall, parseToolBlocks, type ToolDefinition } from "./tool_format.ts";
import { buildFirstRoundPrompt, buildHandoverPrompt, buildToolsMessage } from "./tool_prompt.ts";
import { log } from "./log.ts";
import { detectInjection, isInjected } from "./injection_guard.ts";
import { estimateTokens, estimateUsage, type Usage, type UsageLedger } from "./usage.ts";
import { findForeignToolCall } from "./protocol_guard.ts";
import {
  COMPACTION_PROMPT,
  MIN_FINGERPRINT_HITS,
  PREFIX_PROMPT,
  compactionBlob,
  compactionKind,
  compactionSummary,
  handoverTranscript,
  stripSummaryMarker,
  summaryHash,
  pickSession,
  probesOf,
} from "./compaction_guard.ts";
import { PROTOCOL_CORRECTION } from "./tool_prompt.ts";
import { assertUploads, imagePayloads, imageUrlToPayload, type UploadLimits, type UploadPayload } from "./upload.ts";

/** 这一轮发的是哪一种设定：identity=自我介绍、tools=工具说明。 */
export type SetupStage = "identity" | "tools";
export type SetupStageList = SetupStage | SetupStage[];

export interface ChatBackend {
  models(): string[];
  /**
   * 发送文本到网页，返回原始回答；工具不在这里执行。
   * `stage` 标出这轮发的是设定（发成功后后端要把它记进会话池，之后不再重发）。
   */
  ask(
    platform: string,
    text: string,
    stage?: SetupStageList,
    sessionId?: string,
    opts?: {
      probes?: string[];
      compaction?: boolean;
      onDelta?: (thinking: string, answer: string) => void;
      /** 本轮要上传的图片（文档上传走同一套，见 src/upload.ts）。 */
      images?: UploadPayload[];
      /** 本轮要上传的文档（交接文本走附件时用）。 */
      files?: UploadPayload[];
      /** 附件上传失败时，改用这段文本重发（兜底：优先文件，失败回退粘贴）。 */
      fallbackText?: string;
    },
  ): Promise<{
    answer: string;
    cid?: string;
    url?: string;
    cachedTokens?: number;
  }>;
  /**
   * 这一页对话里已经发过哪些“设定”（自我介绍 / 工具说明）。
   * 给了就按它决定这轮要不要重发；不给（测试里的假后端）就当都没发过。
   */
  setupState?(platform: string, sessionId?: string): Promise<{ identity: boolean; tools: boolean; turns: number }>;
  rankSessions?(blob: string): Promise<Array<{ sessionId: string; hits: number }>>;
  /** 平台的上传能力（文档口/图片口白名单）。给了就在开浏览器之前先校验。 */
  uploadLimits?(platform: string): UploadLimits;
  /** 压缩完打标记：记下压缩时绑定的 session id（会话身份只有它一个来源）。 */
  markRotation?(platform: string, sessionId?: string): Promise<void>;
  hasRotation?(platform: string, sessionId?: string): Promise<boolean>;
  /** 这个 session id 在账本里有没有注册过记录。 */
  hasSession?(platform: string, sessionId?: string): Promise<boolean>;
  /** 换会话：清空页面 + 账本重开（摘要随后当开场发进去）。 */
  rotate?(platform: string, sessionId?: string): Promise<void>;
  /** 这页对话的开场是用哪份摘要拼的（没拼过就是空串）。 */
  handoverHash?(platform: string, sessionId?: string): Promise<string>;
  /** 记下这页对话的开场用的是哪份摘要。 */
  markHandover?(platform: string, sessionId: string | undefined, hash: string): Promise<void>;
  /** 会话池快照（对账用）。 */
  sessionStatus?(): Promise<unknown[]>;
  /** 基线对齐：拿页面现在的真实内容重算上下文起点。 */
  rebaseSession?(platform: string, mode?: "max" | "page" | "turns" | "set", tokens?: number): Promise<unknown>;
}

export interface ServerOptions {
  backend: ChatBackend;
  token?: string;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  /** 可选账本：每轮问答按字符估算 token 后累计到 state_dir/usage.json。 */
  usage?: UsageLedger;
  /**
   * 是否把估算的 usage 放进响应（默认放）。
   * 关掉之后上游网关（如 New API）会自己用 tokenizer 数一遍，
   * 于是能拿它的数字和我们账本里的估算对比——这才是「口径好不好」的证据。
   */
  usageInResponse?: boolean;
  /** 围栏：只允许 pi 客户端（User-Agent 以 pi 开头）。默认开。 */
  allowOnlyPi?: boolean;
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
/**
 * 抓一份进来的原始请求，方便人看「客户端到底发了什么」。
 * 只碰我们收到的字（红线：不读站点后台、不抓它的内部请求）。
 * 设了 `WEBPILOT_CAPTURE_DIR` 才写，一个请求一个文件，目录里只留最近 20 份。
 */
async function captureRequest(dir: string | undefined, req: IncomingMessage, raw: string): Promise<void> {
  if (!dir) return;
  try {
    const { mkdir, readdir, unlink, writeFile } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    const at = new Date().toISOString().replace(/[:.]/g, "-");
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {}
    await writeFile(
      join(dir, `req-${at}.json`),
      JSON.stringify({ at, method: req.method, url: req.url, headers: req.headers, body }, null, 2),
    );
    const files = (await readdir(dir)).filter((name) => name.startsWith("req-")).sort();
    for (const name of files.slice(0, Math.max(0, files.length - 20))) await unlink(join(dir, name));
  } catch (error) {
    log(`⚠ 抓包失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

/** 交接文本走附件时，输入框里只发这一句。 */
export const HANDOVER_FILE_PROMPT = "接着上面这段继续做。\n\n历史在附件 handover.md 里，先读它。";

function fenceOutput(content: string): string {
  const fence = content.includes("```") ? "````" : "```";
  return `${fence}\n${content.replace(/\n+$/, "")}\n${fence}`;
}

/**
 * 客户端回传的末尾 tool 消息，简单地回灌给网页模型：
 * 说清「哪个工具、结果是什么」，结果放代码块里防止被站点 markdown 改写，不加任何反复提示语。
 * 首轮带 tools 时由调用方走渐进式暴露，tool_choice=none 不注入。
 */
/**
 * 从消息里取图片（OpenAI `image_url` part；pi 也发 `image_url`）。
 * 只认**最后一条带图的 user 消息**——历史里的图早就在网页会话里了，不重复传。
 */
export function imagesFromMessages(messages: ChatMessage[]): UploadPayload[] {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== "user" || typeof message.content === "string" || !Array.isArray(message.content)) continue;
    const urls: string[] = [];
    for (const part of message.content as Array<Record<string, unknown>>) {
      if (part?.type === "image_url") {
        const value = part.image_url;
        const url = typeof value === "string" ? value : (value as { url?: string } | undefined)?.url;
        if (typeof url === "string" && url !== "") urls.push(url);
      } else if (part?.type === "input_image" && typeof part.url === "string") {
        urls.push(part.url);
      }
    }
    if (urls.length > 0) return imagePayloads(urls.map((url, index) => imageUrlToPayload(url, index)));
  }
  return [];
}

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
  // 防护：跳过已知的自动注入消息（压缩/分支摘要、bash 执行输出），
  // 取最后一条真正的用户文本。未知注入当用户文本（无法区分）。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    const text = contentToString(message.content);
    if (text === "") continue;
    if (isInjected(text)) {
      log(`  跳过自动注入消息（${detectInjection(text)}）`);
      continue;
    }
    // 剥离 pi 压缩摘要标记（交接上下文不该当用户的话发给网页）。
    return stripSummaryMarker(text);
  }
  return "";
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

  /** 围栏：只允许 pi 客户端（User-Agent 以 pi 开头，或带 x-session-id 亲和头）。 */
  private checkPiClient(req: IncomingMessage): boolean {
    if (this.opts.allowOnlyPi === false) return true;
    const ua = (req.headers["user-agent"] ?? "").toString();
    if (/^pi(\/|\s|$)/i.test(ua)) return true;
    // pi 经 New API 转发时 UA 会被改成 New API 的，但 x-session-id 是 pi 特有的亲和头。
    return req.headers["x-session-id"] !== undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let platformForLog = "";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true });
      // 围栏：只允许 pi 客户端（health 除外，探活不受限）。
      if (!this.checkPiClient(req)) {
        return json(res, 403, makeOpenAiError("只允许 pi 客户端使用", "forbidden"));
      }
      if (req.method === "GET" && url.pathname === "/v1/sessions") {
        if (!this.checkAuth(req)) return json(res, 401, makeOpenAiError("unauthorized"));
        const sessions = (await this.opts.backend.sessionStatus?.()) ?? [];
        return json(res, 200, { object: "list", data: sessions });
      }
      if (req.method === "POST" && url.pathname === "/v1/sessions/rebase") {
        if (!this.checkAuth(req)) return json(res, 401, makeOpenAiError("unauthorized"));
        const rawRebase = await readBody(req, this.opts.maxBodyBytes ?? MAX_BODY);
        const wanted = rawRebase.trim()
          ? (JSON.parse(rawRebase) as { model?: string; mode?: "max" | "page" | "turns" | "set"; tokens?: number })
          : {};
        const targets = wanted.model ? [wanted.model] : this.opts.backend.models();
        const out: unknown[] = [];
        for (const model of targets) out.push(await this.opts.backend.rebaseSession?.(model, wanted.mode, wanted.tokens));
        return json(res, 200, { object: "list", data: out });
      }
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
      await captureRequest(process.env.WEBPILOT_CAPTURE_DIR, req, raw);
      let body: ChatCompletionRequest;
      try {
        body = JSON.parse(raw) as ChatCompletionRequest;
      } catch {
        return json(res, 400, makeOpenAiError("请求体不是合法 JSON"));
      }
      if (!body || !Array.isArray(body.messages)) return json(res, 400, makeOpenAiError("messages 必须是数组"));
      const platform = String(body.model ?? "");
      platformForLog = platform;
      if (!this.opts.backend.models().includes(platform)) {
        return json(res, 404, makeOpenAiError(`未知模型: ${platform}`));
      }
      const messages = body.messages as ChatMessage[];
      const tools = selectTools(body);
      const toolMessages = lastToolMessages(messages);
      const pagePrompt = buildPagePrompt(messages, tools, body.tool_choice);
      // 图片（OpenAI image_url part）→ 上传 payload。校验在浏览器之前做（唯一拦截口）。
      const images = imagesFromMessages(messages);
      if (images.length > 0) {
        const limits = this.opts.backend.uploadLimits?.(platform);
        if (limits) assertUploads(platform, limits, { images });
        log(`  ${platform} 本轮带 ${images.length} 张图：${images.map((img) => img.name).join(", ")}`);
      }
      if (toolMessages.length > 0 && !pagePrompt) {
        return json(res, 400, makeOpenAiError("tool 消息内容为空"));
      }
      if (toolMessages.length === 0 && !pagePrompt && images.length === 0) {
        return json(res, 400, makeOpenAiError("缺少 user 消息"));
      }
      if (toolMessages.length === 0 && !pagePrompt && images.length > 0) {
        // 只有图没有字：我们不替客户端编提示词
        return json(res, 400, makeOpenAiError("只发了图片没写文字：user 消息里要带上文字说明"));
      }

      // 会话粘性只认 x-session-id（照 agentline：pi 的 openrouter 亲和格式发这个头）。
      // 没带就退回按平台粘，并在日志里说清楚——不假装自己有会话。
      const compaction = compactionKind(messages);
      const probes = probesOf(messages);
      let sessionId = headerSessionId(req);
      // pi 压缩完成后，下一轮请求里会带这条标记：看到了就说明上一轮压缩真的生效了。
      // pi 的压缩摘要消息 content 是 parts 数组（[{type:"text",text:...}]），
      // 不是字符串。用 contentToString 统一处理。
      const compactedBefore = messages.some(
        (m) => contentToString(m.content).startsWith("The conversation history before this point was compacted"),
      );
      if (compactedBefore) log(`  上下文已压缩（pi 的摘要标记在消息里）`);
      if (compaction && !sessionId) {
        // pi 压缩时不挂 x-session-id（cacheRetention: "none"），只能靠指纹找回是哪个会话。
        const ranked = (await this.opts.backend.rankSessions?.(compactionBlob(messages))) ?? [];
        const pick = pickSession(ranked);
        if (pick.kind === "none") {
          throw new WebPilotError(
            "COMPACTION_UNBOUND",
            `压缩请求绑不上会话：指纹最高只命中 ${pick.best} 条（要求 ≥ ${MIN_FINGERPRINT_HITS}）`,
          );
        }
        if (pick.kind === "tied") {
          throw new WebPilotError(
            "COMPACTION_UNBOUND",
            `压缩请求绑不上会话：指纹并列命中 ${pick.best} 条 → ${pick.candidates.join(" / ")}`,
          );
        }
        sessionId = pick.sessionId || undefined;
        log(`  压缩请求（${compaction}）：指纹命中 ${pick.hits} 条 → 会话 ${sessionId ? sessionId.slice(0, 12) : "未带 id 的那个"}`);
      }
      // 围栏：别处会话搬不过来。带历史（>2 条 user）却没绑定已注册会话 → 拒绝。
      // 豁免：压缩请求（指纹绑定）、带 pi 压缩摘要标记的请求（压缩后第一轮）。
      // 第一次请求（≤2 条 user）允许按平台粘。
      if (!compaction && !compactedBefore) {
        const userCount = messages.filter((m) => m.role === "user").length;
        if (userCount > 2) {
          const registered = sessionId
            ? (await this.opts.backend.hasSession?.(platform, sessionId) ?? false)
            : false;
          if (!registered) {
            // 拒绝前抓一份请求概要 + 完整内容，方便诊断「别处会话搬过来」到底带了多少信息。
            const sizes = messages.map((m) => {
              const text = typeof m.content === "string" ? m.content : contentToString(m.content);
              return `${m.role}:${text.length}`;
            });
            log(
              `  围栏拒绝：user=${userCount} 总条数=${messages.length} `
              + `总字符=${messages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : contentToString(m.content).length), 0)} `
              + `带summary标记=${compactedBefore} 会话=${sessionId ?? "无"} `
              + `明细=${sizes.join(" ")}`
            );
            try {
              const { writeFile } = await import("node:fs/promises");
              await writeFile("/tmp/webpilot-dump.json", JSON.stringify({ platform, sessionId, userCount, messages }, null, 2));
              log("  完整请求已写入 /tmp/webpilot-dump.json");
            } catch {}
            throw new WebPilotError(
              "BAD_SESSION_ID",
              `带历史的请求必须绑定已注册的会话（user=${userCount}）：别处会话搬不过来，请在同一 tab 续接`,
            );
          }
        }
      }
      // 外部客户端（如 pi）执行工具；webpilot 只把网页输出转成 tool_calls。
      // 渐进式暴露：一个网页会话里只做一次——先发用户的话 + 身份提示（不带工具），
      // 再发工具清单（只认 markdown 代码块），取这一轮回答。
      // 之后同一个会话里的请求只发用户的话（设定已经在上下文里了，不再每轮重复）。
      const sent: string[] = [];
      const startedAt = Date.now();
      // 记账状态：账要记「花掉的」，不是「成功的」。
      // 一次 HTTP 请求里可能问网页好几轮（身份、工具说明、协议纠正），每轮单独记一笔；
      // 抛错的那一轮也记——那些字确实进了网页，模型之后每一轮都要重读。
      let cachedBase: number | null = null; // 本次请求开始时网页里的上下文
      let carried = 0; // 本次请求内前面几轮已经产生、下一问要重读的部分
      let lastUsage: Usage | null = null;
      let result;
      // 压缩完 pi 下一轮会带一条带 `<summary>` 的 user 消息回来：这时才换会话。
      // 为什么等这一轮：pi 可能发 1～2 个压缩请求，第二个还要靠旧页面的指纹绑定，不能提前清。
      let pageText = pagePrompt;
      // 这一轮换会话时要记的摘要指纹：**等发完再记**。
      // 发送失败时不能记，否则页面是空的、账本却说开场发过了，下一轮就不会再拼。
      let handoverToMark: string | null = null;
      /** 交接文本走附件时的文件（空 = 走文本粘贴）。 */
      let handoverFile: UploadPayload[] = [];
      /** 附件上传失败时回退用的整段文本。 */
      let handoverFallback = "";
      const handover = compaction ? null : compactionSummary(messages);
      // 带 pi 压缩摘要标记的请求：换新会话，摘要 + 对话当开场。
      // 但 pi 的摘要消息会一直留在历史里，所以只能拿**摘要指纹**判断是不是新的一次压缩：
      // 同一份摘要已经当开场发过 → 这一轮按普通增量发（新用户话 / bash 结果），
      // 否则每一轮都会把刚聊的页面再清一遍，工具结果永远进不了网页。
      if (handover && compactedBefore) {
        const hash = summaryHash(handover);
        if (!this.opts.backend.handoverHash || !this.opts.backend.markHandover) {
          // 接线漏了就会每轮都清页面重建开场（真机踩过一次），所以这里叫一声。
          log(`⚠ 后端没接摘要指纹（handoverHash/markHandover）：这一轮换会话，之后每轮都会重来`);
        }
        const already = (await this.opts.backend.handoverHash?.(platform, sessionId)) ?? "";
        if (already !== hash) {
          await this.opts.backend.rotate?.(platform, sessionId);
          const transcript = handoverTranscript(messages);
          const fullText = buildHandoverPrompt(handover, transcript);
          // 优先发文件：平台文档口收 .md/.txt 就把交接文本当附件发，输入框只发一句话。
          // 兜底再粘贴整段（平台不收附件 / 上传失败时回退，见 targets.chat）。
          const limits = this.opts.backend.uploadLimits?.(platform);
          const canFile = Boolean(limits && limits.docAccept.includes(".md"));
          if (canFile) {
            handoverFile = [{
              name: "handover.md",
              buffer: Buffer.from(`${handover}\n\n${transcript}`, "utf8"),
              mimeType: "text/markdown",
            }];
            handoverFallback = fullText;
            pageText = HANDOVER_FILE_PROMPT;
            log(`  压缩后第一轮：换会话，交接文本走附件 handover.md（${handover.length + transcript.length} 字），输入框只发一句话`);
          } else {
            pageText = fullText;
            log(`  压缩后第一轮：换会话，摘要 + 对话当开场（摘要 ${handover.length} 字，对话 ${transcript.length} 字）`);
          }
          handoverToMark = hash;
        } else {
          log(`  摘要（${hash}）已经当过这页的开场，这一轮按增量发`);
        }
      }
      const setupRaw = (await this.opts.backend.setupState?.(platform, sessionId))
        ?? { identity: false, tools: false, turns: 0 };
      // 轮数是设定决策的唯一依据：只有 0→1（身份）和 1→2（工具说明）这两轮发设定。
      // 后端没给 turns 时按设定状态推断，兼容测试里的假后端。
      const setup = {
        ...setupRaw,
        turns: setupRaw.turns ?? (setupRaw.tools ? 2 : setupRaw.identity ? 1 : 0),
      };
      log(
        `→ ${platform} 流式=${body.stream === true ? "是" : "否"} 消息=${messages.length}`
        + ` 工具=${tools?.length ?? 0} 工具结果=${toolMessages.length}`
        + ` 会话=${sessionId ? sessionId.slice(0, 12) : "未带(按平台粘)"} 轮=${setup.turns}`
        + ` 设定[身份=${setup.identity ? "已发" : "未发"} 工具=${setup.tools ? "已发" : "未发"}]`,
      );
      const askOpts = { probes };
      /**
       * 发一次给网页：返回就记账，抛错也记账。
       * 抛错那一轮回答按 0 算（宁少不多，不造账），但发进去的字照样进账。
       */
      const askWeb = async (
        text: string,
        stage?: SetupStageList,
        compacting = false,
        onDelta?: (thinking: string, answer: string) => void,
        attach: UploadPayload[] = [],
        files: UploadPayload[] = [],
        fallbackText = "",
      ): Promise<Awaited<ReturnType<typeof this.opts.backend.ask>>> => {
        sent.push(text);
        // 附件里的字也是我们发出去的字（红线：只算自己发/收的字），一并进账。
        for (const file of files) sent.push(file.buffer.toString("utf8"));
        try {
          const result = await this.opts.backend.ask(
            platform,
            text,
            stage,
            sessionId,
            {
              ...(compacting ? { ...askOpts, compaction: true } : askOpts),
              ...(onDelta ? { onDelta } : {}),
              ...(attach.length > 0 ? { images: attach } : {}),
              ...(files.length > 0 ? { files } : {}),
              ...(fallbackText !== "" ? { fallbackText } : {}),
            },
          );
          if (cachedBase === null) cachedBase = result.cachedTokens ?? 0;
          const usage = estimateUsage(text, result.answer, cachedBase + carried);
          await this.opts.usage?.record(platform, usage, result.cid ?? "");
          carried += estimateTokens(text) + estimateTokens(result.answer);
          lastUsage = usage;
          return result;
        } catch (error) {
          const usage = estimateUsage(text, "", (cachedBase ?? 0) + carried);
          await this.opts.usage?.record(platform, usage, "");
          throw error;
        }
      };
      // 流式（SSE）：思考区/回答区增量实时吐；工具调用等代码块闭合后发。
      const streamId = `chatcmpl-${platform}-${Date.now()}`;
      const streamCreated = Math.floor(Date.now() / 1000);
      let lastThinking = "";
      if (body.stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-webpilot-stream": "live",
        });
        res.write(toSseEvent({
          id: streamId, object: "chat.completion.chunk", created: streamCreated, model: platform,
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
        }));
      }
      const streamOnDelta = body.stream
        ? (thinking: string) => {
          // **正文不吐增量**。页面流式读到的是渲染后的文本，markdown 代码块在 DOM 里已经变成
          // 带标题和行号的代码框，围栏反引号不存在——没法区分正文和命令，吐出去就是重复
          // （客户端会同时看到“正文里一条命令”和“一个工具调用”）。
          // 正文等答完、解析完，用 parsed.text 一次发。
          if (thinking.length <= lastThinking.length) return;
          const chunk: ChatCompletionChunk = {
            id: streamId, object: "chat.completion.chunk", created: streamCreated, model: platform,
            choices: [{ index: 0, delta: { reasoning_content: thinking.slice(lastThinking.length) }, finish_reason: null }],
          };
          lastThinking = thinking;
          res.write(toSseEvent(chunk));
        }
        : undefined;
      if (compaction) {
        // pi 分两种请求：历史/更新要全量交接摘要；切点在一轮中间时另发一个
        // turn-prefix，它只要「这一轮开头」，用全量指令会让 pi 存两份重复摘要。
        const compactionPrompt = compaction === "prefix" ? PREFIX_PROMPT : COMPACTION_PROMPT;
        log(`  压缩（${compaction}）：发给网页写摘要，不发设定、不计轮数`);
        result = await askWeb(compactionPrompt, undefined, true);
        // 摘要已经回给 pi 了：下一次正常请求（带 `<summary>`）时清页面换会话。
        await this.opts.backend.markRotation?.(platform, sessionId);
      } else if (toolMessages.length > 0) {
        result = await askWeb(pageText, undefined, false, streamOnDelta, images, handoverFile, handoverFallback);
      } else if (body.tool_choice !== "none" && tools && tools.length > 0 && setup.turns === 0 && !setup.identity) {
        // 第一轮：身份 + 工具说明合并发，一轮搞定。
        const firstPrompt = buildFirstRoundPrompt(pageText, tools);
        log(`  轮1：用户的话 + 身份 + 工具说明（合并一轮发）`);
        // 交接文本走附件时，附件也得带上（这一轮就是压缩后的第一轮）
        result = await askWeb(firstPrompt, ["identity", "tools"], false, streamOnDelta, images, handoverFile, handoverFallback);
      } else if (body.tool_choice !== "none" && tools && tools.length > 0 && setup.turns === 1 && !setup.tools) {
        // 旧会话迁移：身份发过、工具还没给过，只补工具说明。
        const toolsMessage = buildToolsMessage(tools);
        if (!toolsMessage) {
          return json(res, 400, makeOpenAiError("tools 里没有可用的工具名"));
        }
        log(`  轮1：只补工具说明`);
        result = await askWeb(toolsMessage, "tools", false, streamOnDelta, images, handoverFile, handoverFallback);
      } else {
        result = await askWeb(pageText, undefined, false, streamOnDelta, images, handoverFile, handoverFallback);
      }
      let parsed = compaction ? { calls: [], text: result.answer } : parseToolBlocks(result.answer, tools);
      // 开场真的发出去了，才记下用的是哪份摘要（下一轮据此不再重建）。
      if (handoverToMark) {
        await this.opts.backend.markHandover?.(platform, sessionId, handoverToMark);
      }
      let toolCalls = parsed.calls.map((call) => buildOpenAiToolCall(call));
      // 压缩轮的回答是一段摘要：不解析工具、不做协议纠正、不重发。
      let foreign = compaction ? null : findForeignToolCall(result.answer);
      if (!compaction && foreign && toolCalls.length === 0) {
        log(`⚠ ${platform} 回答里出现 ${foreign}，往网页里纠正一次`);
        result = await askWeb(PROTOCOL_CORRECTION);
        parsed = parseToolBlocks(result.answer, tools);
        toolCalls = parsed.calls.map((call) => buildOpenAiToolCall(call));
        foreign = findForeignToolCall(result.answer);
        if (foreign && toolCalls.length === 0) {
          // 纠正一次还这样：不无限重发，明确失败，让调用方看见。
          throw new WebPilotError(
            "PROTOCOL_VIOLATION",
            `PROTOCOL_VIOLATION: 网页模型没按协议走，纠正一次后还是 ${foreign}`
            + `（我们只认 markdown 代码块 + 语言标记写工具名）。尾巴：${result.answer.slice(-160).replace(/\n/g, "⏎")}`,
          );
        }
      }
      if (foreign) log(`⚠ ${platform} 回答里混了 ${foreign}，但有 ${toolCalls.length} 个合法代码块调用`);
      if (!compaction && body.tool_choice === "required" && toolCalls.length === 0) {
        // 不兜底、不重发：模型没给出工具调用就明确失败，让调用方看见。
        throw new WebPilotError("TOOL_CHOICE_REQUIRED", "tool_choice=required，但网页模型这一轮没有输出工具调用");
      }
      const message: ChatMessage = toolCalls.length > 0
        ? assistantToolCallsMessage(toolCalls, parsed.text || null)
        : { role: "assistant", content: parsed.text || null };
      log(`← ${platform} ${Date.now() - startedAt}ms 回答=${result.answer.length}字 工具调用=${toolCalls.length}`);
      // 老项目口径：全部自己累计，不读站点后台、不查它的日志。
      // 逐轮的账在 askWeb 里已经记完了（失败轮也记），这里只把最后一轮的 usage 回给客户端。
      const usage = lastUsage ?? estimateUsage(sent.join("\n\n"), result.answer, result.cachedTokens ?? 0);
      const cached = usage.cached_tokens ?? 0;
      const wireUsage = {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
        ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
      };
      const response = makeChatCompletion(platform, message, undefined, this.opts.usageInResponse === false ? undefined : wireUsage);
      if (body.stream) {
        // 正文一次性发（流式期间只吐了思考区）。parsed.text 已经把工具调用块剔掉了，
        // 所以工具调用场景这里为空，不会和 tool_calls 重复。
        if (parsed.text) {
          res.write(toSseEvent({
            id: streamId, object: "chat.completion.chunk", created: streamCreated, model: platform,
            choices: [{ index: 0, delta: { content: parsed.text }, finish_reason: null }],
          }));
        }
        const toolCallChunks = streamCompletionEvents(response, false).filter(
          (chunk) => chunk.choices[0]?.delta?.tool_calls,
        );
        for (const chunk of toolCallChunks) res.write(toSseEvent(chunk));
        const final = streamCompletionEvents(response, body.stream_options?.include_usage === true)
          .filter((chunk) => chunk.choices[0]?.finish_reason !== null || chunk.usage)
          .at(-1);
        if (final) res.write(toSseEvent(final));
        res.write(toSseEvent("[DONE]"));
        res.end();
        return;
      }
      return json(res, 200, response);
    } catch (error) {
      const status = httpStatusFor(error);
      const message = error instanceof Error ? error.message : String(error);
      log(`✖ ${platformForLog || "?"} ${status}: ${message}`);
      if (!res.headersSent) {
        // **强制停**：所有错误一律不让下游重试。
        // pi 的重试决策看 status（408/409/429/≥500 会重试）+ errorMessage 文本模式，
        // 所以这里双保险：x-should-retry: false 头（优先级高于 status）+ message 不带
        // 任何可重试模式词（server error / rate limit / timeout / overloaded…）。
        // 网关侧也不自动重发、不兜底——失败就是失败。
        res.setHeader("x-should-retry", "false");
        const code = error instanceof WebPilotError ? error.code : "INTERNAL_ERROR";
        json(res, status, makeOpenAiError(message, status === 500 ? "server_error" : "invalid_request_error", code));
      } else {
        // 流已经开始了，状态码改不了。吐一个明确的 error 事件 + 带错误码的收尾 chunk，
        // 让下游看到的是「服务端报错：代码」而不是「流莫名其妙断了」。
        // 同样不给任何可重试的字样。
        const code = error instanceof WebPilotError ? error.code : "INTERNAL_ERROR";
        res.write(toSseRawEvent({ error: { message, type: "server_error", code } }));
        res.write(toSseRawEvent({
          id: `chatcmpl-${platformForLog || "?"}-${Date.now()}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: platformForLog || "?",
          choices: [{ index: 0, delta: {}, finish_reason: `webpilot_${code}` }],
        }));
        res.write(toSseEvent("[DONE]"));
        res.end();
      }
    }
  }
}

/**
 * HTTP 状态映射（学老项目 AIweb2mcp 的错误契约）：
 * - 400：客户端请求侧问题（协议/参数/工具选择/压缩绑定失败）
 * - 429：每日轮次护栏（RateLimitError）
 * - 500：网关/网页侧失败（浏览器、掉登录、验证码、会话丢失、超时、上传失败）
 *   ——这些不是客户端请求错了，伪装成 4xx 会让客户端误判成自己的问题而不重试。
 * - 未知错误一律 500，保留原消息，不静默吞。
 */
function httpStatusFor(error: unknown): number {
  if (error instanceof RateLimitError) return 429;
  if (error instanceof BrowserError || error instanceof SessionLostError
    || error instanceof CaptchaError || error instanceof LoginExpiredError
    || error instanceof UploadError || error instanceof SelectorError) return 500;
  if (error instanceof WebPilotError && (error.code === "TIMEOUT" || error.code === "NO_ANSWER_STARTED")) return 500;
  if (error instanceof WebPilotError) return 400;
  return 500;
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

/** 会话 id：只认 `x-session-id`（pi 的 openrouter 亲和格式）。 */
function headerSessionId(req: IncomingMessage): string | undefined {
  const raw = req.headers["x-session-id"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = (value ?? "").trim();
  if (!trimmed) return undefined;
  // 会话 id 会进账本键和文件名之外的所有地方，脏值直接拒（脏值会把账本搞成一堆垃圾条目）。
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(trimmed)) {
    throw new WebPilotError("BAD_SESSION_ID", `x-session-id 不合法（只允许字母数字 . _ : -，最长 128）：${trimmed.slice(0, 40)}`);
  }
  return trimmed;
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
