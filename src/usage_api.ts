import { WebPilotError } from "./errors.ts";
import { log } from "./log.ts";

/**
 * 网站自己的账。
 *
 * 我们只往页面里打一句话，页面自己会把整段对话发给模型——那笔 token 只有站点自己知道。
 * 所以这里登进站点自己的 API，取「刚才那次请求」的真实 prompt/completion。
 * 拿不到就返回 null，让调用方按自己累计记，绝不瞎猜。
 */
export interface UsageApiConfig {
  /** 站点根地址，例如 http://192.168.31.213:3000 */
  base: string;
  /** 站点账号；不给就读环境变量 WEBPILOT_SITE_USER（密码别写进仓库） */
  username?: string;
  /** 不给就读环境变量 WEBPILOT_SITE_PASS */
  password?: string;
  /** 只要这个渠道号的记录（游乐场自己的那条） */
  channel?: number;
  /** 或按模型名过滤 */
  model?: string;
}

interface LogItem {
  created_at?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  channel?: number;
  model_name?: string;
}

export class SiteUsageApi {
  private readonly cfg: UsageApiConfig;
  private token = "";
  private tokenAt = 0;

  constructor(cfg: UsageApiConfig) {
    this.cfg = cfg;
  }

  private creds(): { username: string; password: string } {
    const username = this.cfg.username ?? process.env.WEBPILOT_SITE_USER ?? "";
    const password = this.cfg.password ?? process.env.WEBPILOT_SITE_PASS ?? "";
    if (!username || !password) {
      throw new WebPilotError("USAGE_API", "站点账号没配：填 usage_api.username/password，或设 WEBPILOT_SITE_USER / WEBPILOT_SITE_PASS");
    }
    return { username, password };
  }

  private async login(): Promise<string> {
    if (this.token && Date.now() - this.tokenAt < 10 * 60_000) return this.token;
    const { username, password } = this.creds();
    const res = await fetch(`${this.cfg.base.replace(/\/+$/, "")}/api/user/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const body = (await res.json().catch(() => ({}))) as { data?: { access_token?: string }; message?: string };
    const token = body.data?.access_token;
    if (!res.ok || !token) {
      throw new WebPilotError("USAGE_API", `站点登录失败：${res.status} ${body.message ?? ""}`.trim());
    }
    this.token = token;
    this.tokenAt = Date.now();
    return token;
  }

  /** 取 `sinceMs` 之后最新的那条请求记录（就是网页刚发出去的那笔）。 */
  async lastUsage(sinceMs: number): Promise<{ prompt: number; completion: number } | null> {
    const base = this.cfg.base.replace(/\/+$/, "");
    const token = await this.login();
    const url = `${base}/api/log/self?p=0&page_size=20&type=0`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new WebPilotError("USAGE_API", `取站点日志失败：${res.status}`);
    const body = (await res.json()) as { data?: { items?: LogItem[] } | LogItem[] };
    const raw = body.data;
    const items = Array.isArray(raw) ? raw : (raw?.items ?? []);
    const since = Math.floor(sinceMs / 1000) - 5;
    const picked = items
      .filter((item) => {
        if (typeof item.created_at !== "number" || item.created_at < since) return false;
        if (this.cfg.channel !== undefined && item.channel !== this.cfg.channel) return false;
        if (this.cfg.model && item.model_name !== this.cfg.model) return false;
        return true;
      })
      .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
    if (!picked) return null;
    const prompt = Number(picked.prompt_tokens ?? 0);
    const completion = Number(picked.completion_tokens ?? 0);
    if (!prompt) return null;
    log(`  站点日志：prompt=${prompt} completion=${completion}（channel=${picked.channel} model=${picked.model_name}）`);
    return { prompt, completion };
  }
}
