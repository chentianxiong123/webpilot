import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface MockReply {
  answer: (prompt: string, round: number) => string;
}

interface Session {
  cid: string;
  title: string;
  messages: Array<{ role: "user" | "assistant"; text: string }>;
}

export class MockChatSite {
  private server: Server | null = null;
  private sessions = new Map<string, Session>();
  private seq = 0;
  readonly replies: string[] = [];
  defaultReply = "已收到。";
  /** 模拟站点 markdown 改写用户消息：把纯数字行吃掉（真实站点会这样） */
  mangleUser = false;
  /** >0 时只保留最近这么多条消息（模拟站点虚拟化：加新的、删旧的，DOM 条数不变）。 */
  maxRows = 0;
  /** 模拟静默发送失败：点了发送但页面上什么都不出现 */
  dropSends = false;
  /**
   * 模拟真机踩过的「上游没回」：站点收下消息、挂了个**空的**回答气泡，然后什么都不写。
   * 这时候我们的回答选择器根本看不到东西，只能靠 first_answer_timeout_ms 早报。
   */
  emptyAnswer = false;
  /** 模拟 CodeMirror 代码块：带行号栏和语言标签栏（真实站点会这样） */
  codeMirror = false;
  /** 模拟真实站点：代码块外壳（只有语言标签）先出现，正文晚一点才渲染。 */
  shellFirstMs = 0;
  /** 回答气泡里带「思考过程」节点（老项目 mock 的 thinking 区）。 */
  thinking = false;
  /** 回答气泡里带「引用 N 篇」节点（老项目 mock 的 sources 区）。 */
  sources = false;
  /** 模拟 CodeMirror 虚拟化：DOM 只渲染前两行，完整内容只在编辑器文档里。 */
  virtualizeCode = false;
  delayMs = 20;
  active = 0;
  maxActive = 0;
  requests = 0;
  loggedIn = true;

  /** 预置一个历史会话（续接测试用）。 */
  seedSession(cid: string, messages: Array<{ role: "user" | "assistant"; text: string }>): void {
    this.sessions.set(cid, { cid, title: messages[0]?.text.slice(0, 30) ?? cid, messages: [...messages] });
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const port = (this.server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    if (this.server) await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }

  private html(base: string, captcha = false): string {
    return `<!doctype html><html><head><meta charset="utf-8"><style>
      #loading{display:none}.ai-msg{white-space:pre-wrap}.session-item{cursor:pointer}
    </style></head><body>
    <aside id="sessions">${[...this.sessions.values()].map((s) => `<div class="session-item${s.cid === this.currentPathCid ? "" : ""}" data-cid="${s.cid}">${escapeHtml(s.title)}</div>`).join("")}</aside>
    <div id="login-state">${this.loggedIn ? '<span id="logged-in">已登录</span>' : '<button id="logged-out">登录</button>'}</div>
    <main><div id="messages"></div><div id="loading">正在思考…</div>
      ${captcha ? '<div class="captcha">安全验证：请拖动滑块</div>' : ""}
      <form id="composer"><textarea id="input"></textarea><button id="send-btn" type="button">发送</button><div id="chips"></div></form>
      <button id="clear-btn" aria-label="清空聊天历史">清空聊天历史</button>
      <div id="clear-dialog" role="alertdialog" style="display:none"><button id="clear-cancel">取消</button><button id="clear-ok">清空</button></div>
    </main>
    <script>
      const BASE = ${JSON.stringify(base)};
      const MANGLE = ${this.mangleUser ? "true" : "false"};
      const CODEMIRROR = ${this.codeMirror ? "true" : "false"};
      const SHELL_MS = ${this.shellFirstMs};
      const VIRTUAL_CODE = ${this.virtualizeCode};
      const MAX_ROWS = ${this.maxRows};
      let THINKING = ${this.thinking ? "true" : "false"};
      let SOURCES = ${this.sources ? "true" : "false"};
      let cid = (location.pathname.match(/\\/chat\\/([a-f0-9]+)/) || [])[1] || "";
      const messages = document.getElementById("messages");
      const loading = document.getElementById("loading");
      const input = document.getElementById("input");
      const sessions = document.getElementById("sessions");
      const clearDialog = document.getElementById("clear-dialog");
      document.getElementById("clear-btn").onclick = () => { clearDialog.style.display = "block"; };
      document.getElementById("clear-cancel").onclick = () => { clearDialog.style.display = "none"; };
      document.getElementById("clear-ok").onclick = () => {
        messages.innerHTML = "";
        clearDialog.style.display = "none";
        cid = "";
      };
      const FENCE = String.fromCharCode(96).repeat(3);
      const NL = String.fromCharCode(10);
      function renderCodeBlocks(root, text) {
        const parts = text.split(FENCE);
        parts.forEach((part, index) => {
          if (index % 2 === 0) {
            const prose = part.trim();
            if (prose) {
              const p = document.createElement("p");
              p.textContent = prose;
              root.appendChild(p);
            }
            return;
          }
          const nl = part.indexOf("\\n");
          const lang = (nl >= 0 ? part.slice(0, nl) : "").trim() || "plaintext";
          const body = (nl >= 0 ? part.slice(nl + 1) : part).replace(/\\n+$/, "");
          const block = document.createElement("div");
          block.className = "cm-block";
          const header = document.createElement("div");
          header.className = "cm-header";
          const label = document.createElement("div");
          label.className = "cm-lang";
          label.textContent = lang;
          const copy = document.createElement("button");
          // 真站点的复制按钮是纯图标（只有 aria-label），文字会干扰代码块识别
          copy.setAttribute("aria-label", "复制代码");
          header.appendChild(label);
          header.appendChild(copy);
          block.appendChild(header);
          const editor = document.createElement("div");
          editor.className = "cm-editor";
          const gutters = document.createElement("div");
          gutters.className = "cm-gutters";
          const content = document.createElement("div");
          content.className = "cm-content";
          const allLines = body.split("\\n");
          (VIRTUAL_CODE ? allLines.slice(0, 2) : allLines).forEach((line, n) => {
            const gutter = document.createElement("div");
            gutter.className = "cm-line-number";
            gutter.textContent = String(n + 1);
            gutters.appendChild(gutter);
            const row = document.createElement("div");
            row.className = "cm-line";
            row.textContent = line;
            content.appendChild(row);
          });
          if (VIRTUAL_CODE) {
            // 真站点：CodeMirror 的完整文档挂在 .cm-content 的 cmTile.view.state.doc 上，
            // DOM 里只有视口附近那几行。
            content.cmTile = { view: { state: { doc: { toString: () => body } } } };
          }
          editor.appendChild(gutters);
          editor.appendChild(content);
          block.appendChild(editor);
          root.appendChild(block);
        });
      }
      function add(role, text) {
        const div = document.createElement("div");
        div.className = role === "user" ? "user-msg" : "ai-msg";
        const shown = MANGLE && role === "user"
          ? text.split("\\n").filter((line) => !/^[ \t]*[0-9]+[ \t]*$/.test(line)).join("\\n")
          : text;
        if (role === "assistant" && (THINKING || SOURCES)) {
          if (THINKING) {
            const think = document.createElement("div");
            think.className = "thinking-block";
            think.textContent = "思考过程：先想清楚再答。";
            div.appendChild(think);
          }
          const body = document.createElement("div");
          body.className = "answer-body";
          body.textContent = shown;
          div.appendChild(body);
          if (SOURCES) {
            const src = document.createElement("div");
            src.className = "sources-trigger";
            src.textContent = "引用 3 篇";
            div.appendChild(src);
          }
        } else if (CODEMIRROR && role === "assistant" && shown.includes(FENCE)) renderCodeBlocks(div, shown);
        else div.textContent = shown;
        messages.appendChild(div);
        // 虚拟化：超过上限就把最旧的删掉（条数不变，靠条数判新回答会失灵）
        while (MAX_ROWS > 0 && messages.children.length > MAX_ROWS) messages.removeChild(messages.children[0]);
        return div;
      }
      async function load() {
        const res = await fetch(BASE + "/api/history?cid=" + encodeURIComponent(cid));
        if (!res.ok) return;
        const data = await res.json();
        messages.innerHTML = "";
        for (const m of data.messages) add(m.role, m.text);
        renderSessions(data.sessions, cid);
      }
      function renderSessions(list, active) {
        sessions.innerHTML = "";
        for (const s of list) {
          const div = document.createElement("div");
          div.className = "session-item" + (s.cid === active ? " active" : "");
          div.dataset.cid = s.cid;
          div.textContent = s.title;
          div.onclick = () => { location.href = BASE + "/chat/" + s.cid; };
          sessions.appendChild(div);
        }
      }
      async function send() {
        const text = input.value.trim();
        if (!text) return;
        // 渲染开关由服务端实时给出：测试里改了 site.codeMirror / shellFirstMs 要立刻生效
        const flags = await (await fetch(BASE + "/api/flags")).json();
        // 模拟「点了发送但什么都没发生」：输入框被清掉、气泡不出现（真机踩过的静默失败）
        if (flags.dropSends) { input.value = ""; return; }
        const codeMirrorNow = flags.codeMirror;
        // 渲染开关每轮现取：测试里改了 site.thinking 要立刻生效（不用 reload 页面）
        THINKING = flags.thinking;
        SOURCES = flags.sources;
        const shellMs = flags.shellFirstMs;
        input.value = "";
        add("user", text);
        loading.style.display = "block";
        // 真站点每轮都把**服务端记的整段对话**发给模型（DOM 里裁掉气泡不影响请求内容）；
        // 这里照样从服务端取历史，测「抓网页真实提示词」那条路。
        const histRes = await fetch(BASE + "/api/history?cid=" + encodeURIComponent(cid));
        const histData = await histRes.json();
        const historyNow = [...histData.messages.map((m) => ({ role: m.role, content: m.text })), { role: "user", content: text }];
        const res = await fetch(BASE + "/api/send", {
          method: "POST", headers: {"content-type": "application/json"},
          body: JSON.stringify({ cid, text, messages: historyNow }),
        });
        const data = await res.json();
        cid = data.cid;
        history.pushState({}, "", BASE + "/chat/" + cid);
        const bubble = add("assistant", "");
        // 上游没回：气泡挂着，一个字都不写（真机的形态就是这个）
        if (flags.emptyAnswer) { loading.style.display = "none"; return; }
        if (shellMs > 0 && codeMirrorNow && data.answer.includes(FENCE)) {
          // 真站点行为：先挂出代码块外壳（语言标签），正文过一会儿才渲染
          const lang = (data.answer.split(FENCE)[1] || "").split(NL)[0].trim() || "plaintext";
          const shell = document.createElement("div");
          shell.className = "cm-block";
          const label = document.createElement("div");
          label.className = "cm-lang";
          label.textContent = lang;
          shell.appendChild(label);
          bubble.appendChild(shell);
          await new Promise((r) => setTimeout(r, shellMs));
          bubble.innerHTML = "";
        }
        for (let i = 0; i < data.answer.length; i += 3) {
          bubble.textContent += data.answer.slice(i, i + 3);
          await new Promise((r) => setTimeout(r, 4));
        }
        if (codeMirrorNow && data.answer.includes(FENCE)) {
          bubble.innerHTML = "";
          renderCodeBlocks(bubble, data.answer);
        }
        if (THINKING || SOURCES) {
          // 流式阶段是纯文字（textContent +=），收尾时再换成带思考/引用的结构，
          // 否则子节点会被流式那步整体覆盖掉。
          bubble.textContent = "";
          if (THINKING) {
            const think = document.createElement("div");
            think.className = "thinking-block";
            think.textContent = "思考过程：先想清楚再答。";
            bubble.appendChild(think);
          }
          const body = document.createElement("div");
          body.className = "answer-body";
          body.textContent = data.answer;
          bubble.appendChild(body);
          if (SOURCES) {
            const src = document.createElement("div");
            src.className = "sources-trigger";
            src.textContent = "引用 3 篇";
            bubble.appendChild(src);
          }
        }
        loading.style.display = "none";
        renderSessions(data.sessions, cid);
      }
      document.getElementById("send-btn").onclick = send;
      input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
      window.__uploaded = [];
      const composer = document.getElementById("composer");
      composer.addEventListener("dragover", (e) => e.preventDefault());
      composer.addEventListener("drop", (e) => {
        e.preventDefault();
        const dt = e.dataTransfer;
        const files = dt && dt.files ? Array.from(dt.files) : [];
        window.__uploaded = files.map((f) => f.name);
        for (const f of files) {
          const chip = document.createElement("div");
          chip.className = "file-item";
          chip.textContent = f.name;
          const close = document.createElement("span");
          close.className = "closeIcon";
          close.textContent = "x";
          close.onclick = () => chip.remove();
          chip.appendChild(close);
          document.getElementById("chips").appendChild(chip);
        }
      });
      load();
    </script></body></html>`;
  }

  private currentPathCid = "";

  private async handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && !url.pathname.startsWith("/api/") && url.pathname !== "/captcha") {
      this.currentPathCid = url.pathname.startsWith("/chat/") ? url.pathname.slice(6) : "";
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(this.html(`http://${req.headers.host}`));
      return;
    }
    if (req.method === "GET" && url.pathname === "/captcha") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(this.html(`http://${req.headers.host}`, true));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/flags") {
      respondJson(res, 200, {
        codeMirror: this.codeMirror,
        shellFirstMs: this.shellFirstMs,
        virtualizeCode: this.virtualizeCode,
        thinking: this.thinking,
        sources: this.sources,
        dropSends: this.dropSends,
        emptyAnswer: this.emptyAnswer,
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/history") {
      const cid = url.searchParams.get("cid") ?? "";
      const session = this.sessions.get(cid);
      respondJson(res, 200, {
        messages: session?.messages ?? [],
        sessions: [...this.sessions.values()].map((s) => ({ cid: s.cid, title: s.title })),
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/send") {
      const body = await readBody(req);
      this.requests += 1;
      this.active += 1;
      this.maxActive = Math.max(this.maxActive, this.active);
      const parsed = JSON.parse(body) as { cid?: string; text?: string };
      const text = parsed.text ?? "";
      let session = parsed.cid ? this.sessions.get(parsed.cid) : undefined;
      if (!session) {
        this.seq += 1;
        session = { cid: `c${this.seq.toString(16).padStart(8, "0")}`, title: text.slice(0, 30), messages: [] };
        this.sessions.set(session.cid, session);
      }
      session.messages.push({ role: "user", text });
      await new Promise((r) => setTimeout(r, this.delayMs));
      const answer = this.replies.length > 0 ? this.replies.shift()! : this.defaultReply;
      session.messages.push({ role: "assistant", text: answer });
      this.active -= 1;
      respondJson(res, 200, {
        cid: session.cid,
        answer,
        sessions: [...this.sessions.values()].map((s) => ({ cid: s.cid, title: s.title })),
      });
      return;
    }
    res.writeHead(404);
    res.end("not found");
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]!));
}

function respondJson(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
