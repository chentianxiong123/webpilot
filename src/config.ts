/** 平台/页面配置：参考 AIweb2mcp 的 platforms_data 但只保留浏览器直连必需字段。 */
export interface ChatPlatformConfig {
  key: string;
  url: string;
  /** 页面匹配（目标发现时按 URL 包含判断） */
  page_url_contains: string;
  ready_selector?: string;
  input_selector: string;
  send_selector?: string;
  message_selector: string;
  assistant_selector?: string;
  user_selector?: string;
  generating_selector?: string;
  /** 对话续接模式：url=地址栏 cid；title=侧边栏标题（商汤） */
  conversation_mode?: "url" | "title";
  conversation_id_pattern?: string;
  conversation_url_fmt?: string;
  sidebar_item_selector?: string;
  sidebar_active_selector?: string;
  /** 回答判定：稳定轮数/轮询间隔/超时 */
  stable_rounds?: number;
  poll_ms?: number;
  answer_timeout_ms?: number;
  /** 人类输入：逐字节奏（ms） */
  typing_min_ms?: number;
  typing_max_ms?: number;
  /** 超过该长度直接粘贴（fill） */
  paste_threshold?: number;
  captcha_texts?: string[];
  captcha_css?: string[];
  /** 移除回答区里的噪声节点 */
  exclude_selectors?: string[];
}

export interface BrowserRuntimeConfig {
  cdp_url: string;
  state_dir: string;
}

export const DEFAULT_PLATFORM: Required<Pick<ChatPlatformConfig,
  "conversation_mode" | "stable_rounds" | "poll_ms" | "answer_timeout_ms" |
  "typing_min_ms" | "typing_max_ms" | "paste_threshold" | "captcha_texts" | "captcha_css" | "exclude_selectors"
>> = {
  conversation_mode: "url",
  stable_rounds: 3,
  poll_ms: 80,
  answer_timeout_ms: 90_000,
  typing_min_ms: 10,
  typing_max_ms: 30,
  paste_threshold: 120,
  captcha_texts: ["安全验证", "拖动滑块", "请完成验证"],
  captcha_css: ['iframe[src*="captcha" i]', 'iframe[src*="verify" i]', 'iframe[src*="geetest" i]', '[class*="captcha" i]'],
  exclude_selectors: [],
};

export function validatePlatformConfig(cfg: ChatPlatformConfig): ChatPlatformConfig {
  if (!cfg.key || !cfg.key.trim()) throw new Error("平台配置 key 不能为空");
  if (!cfg.url) throw new Error(`平台 ${cfg.key} 缺少 url`);
  if (!cfg.page_url_contains) throw new Error(`平台 ${cfg.key} 缺少 page_url_contains`);
  if (!cfg.input_selector) throw new Error(`平台 ${cfg.key} 缺少 input_selector`);
  if (!cfg.message_selector) throw new Error(`平台 ${cfg.key} 缺少 message_selector`);
  if ((cfg.conversation_mode ?? "url") === "url" && (!cfg.conversation_id_pattern || !cfg.conversation_url_fmt)) {
    throw new Error(`平台 ${cfg.key} url 续接模式必须配置 conversation_id_pattern 和 conversation_url_fmt`);
  }
  if ((cfg.conversation_mode ?? "url") === "title" && !cfg.sidebar_item_selector) {
    throw new Error(`平台 ${cfg.key} title 续接模式必须配置 sidebar_item_selector`);
  }
  return cfg;
}

export interface AppRuntimeConfig {
  cdp_url?: string;
  state_dir?: string;
  platforms: ChatPlatformConfig[];
}

function assertUniquePlatforms(platforms: ChatPlatformConfig[]): ChatPlatformConfig[] {
  if (platforms.length === 0) throw new Error("至少需要一个平台配置");
  const seen = new Set<string>();
  for (const platform of platforms) {
    if (seen.has(platform.key)) throw new Error(`平台 key 重复: ${platform.key}`);
    seen.add(platform.key);
  }
  return platforms;
}

export function parseAppConfig(raw: unknown): AppRuntimeConfig {
  if (typeof raw !== "object" || raw === null) throw new Error("配置必须是 JSON 对象或数组");
  if (Array.isArray(raw)) {
    return { platforms: assertUniquePlatforms(raw.map((item) => validatePlatformConfig(item as ChatPlatformConfig))) };
  }
  const obj = raw as Record<string, unknown>;
  if ("platforms" in obj && !Array.isArray(obj.platforms)) throw new Error("platforms 必须是数组");
  if (Array.isArray(obj.platforms)) {
    return {
      ...(typeof obj.cdp_url === "string" ? { cdp_url: obj.cdp_url } : {}),
      ...(typeof obj.state_dir === "string" ? { state_dir: obj.state_dir } : {}),
      platforms: assertUniquePlatforms(obj.platforms.map((item) => validatePlatformConfig(item as ChatPlatformConfig))),
    };
  }
  return { platforms: [validatePlatformConfig(obj as unknown as ChatPlatformConfig)] };
}

export async function loadPlatformConfigFile(path: string): Promise<ChatPlatformConfig> {
  const configs = await loadPlatformConfigsFile(path);
  if (configs.length !== 1) throw new Error("该文件包含多个平台，请使用 loadPlatformConfigsFile / loadAppConfigFile");
  return configs[0]!;
}

export async function loadPlatformConfigsFile(path: string): Promise<ChatPlatformConfig[]> {
  return (await loadAppConfigFile(path)).platforms;
}

export async function loadAppConfigFile(path: string): Promise<AppRuntimeConfig> {
  const { readFile } = await import("node:fs/promises");
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  return parseAppConfig(raw);
}
