/** 平台/页面配置：参考 AIweb2mcp 的 platforms_data 但只保留浏览器直连必需字段。 */
export type SelectorValue = string | string[];

/** 把 selector 配置归一化为候选列表：支持字符串、分号分隔串、数组，去重去空。 */
export function selectorCandidates(value?: SelectorValue | null): string[] {
  if (!value) return [];
  const parts = Array.isArray(value) ? value : String(value).split(";");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const s = String(raw).trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/**
 * 站点选型维度（老项目 `options`）。
 *
 * - `type: "single"`：维度内互斥单选（如秘塔 搜索范围=全网），点选项即生效；
 * - `type: "toggle"`：每个开关独立（深度思考/联网），值为「开」/「关」，可叠加。
 *
 * `list` 是可取值，`default` 是默认值，`maintained` 是真正维护过的值
 * （没维护的默认值要报错，不静默跑偏）。
 */
export interface PlatformOptionConfig {
  type?: "single" | "toggle";
  list?: string[];
  default?: string;
  maintained?: string[];
  /** 打开下拉/定位开关用的选择器。 */
  selector?: string;
  /** single 维度的选项模板，里面写 `{value}`。 */
  item_selector?: string;
}

/**
 * 附件上传能力（老项目 `Provider.upload`）：平台性质结构化进配置，
 * 由 `src/upload.ts::validateUploads` 统一校验——错的上传组合不进浏览器。
 */
export interface UploadConfig {
  /** 拖拽落点 / 上传框选择器。不配就按输入框往上找容器（老项目同款兜底）。 */
  box_selector?: SelectorValue;
  /** 文档口收的后缀（小写，带点）。空 = 没有文档口。 */
  doc_accept?: string[];
  /** 图片口收的后缀（小写，带点）。空 = 图片上传禁用。 */
  image_accept?: string[];
  /** 图片口在 `box_selector` 命中集里的下标（双入口平台，0=文档 1=图片）。 */
  image_box_index?: number;
  /** 文档与图片能不能同轮混发。缺省 false（商汤实测串味）。 */
  mixed_allowed?: boolean;
  /** 菜单两段式入口：点触发器 → 点对应项 → input 挂载后按 accept 选口。 */
  menu_selector?: SelectorValue;
  menu_doc?: SelectorValue;
  menu_image?: SelectorValue;
}

export interface ChatPlatformConfig {
  key: string;
  /** 站点名（从老项目 platforms_data.json 带来的，只是给人看）。 */
  name?: string;
  /** 老项目里的实测备注（选择器怎么来的、踩过什么坑）。 */
  notes?: string;
  url: string;
  /** 页面匹配（目标发现时按 URL 包含判断） */
  page_url_contains: string;
  ready_selector?: SelectorValue;
  input_selector: SelectorValue;
  send_selector?: SelectorValue;
  message_selector: SelectorValue;
  assistant_selector?: SelectorValue;
  user_selector?: SelectorValue;
  generating_selector?: SelectorValue;
  /** 对话续接模式：url=地址栏 cid；title=侧边栏标题（商汤）；none=无会话标识（游乐场类） */
  conversation_mode?: "url" | "title" | "none";
  conversation_id_pattern?: string;
  conversation_url_fmt?: string;
  sidebar_item_selector?: SelectorValue;
  sidebar_active_selector?: SelectorValue;
  /**
   * 清空当前对话（压缩后换会话用）：先点清空按钮，再在弹窗里点确认。
   * 没配就不支持换会话——压缩只写摘要、不动页面。
   */
  clear_button_selector?: SelectorValue;
  clear_confirm_selector?: string;
  /** 弹窗里那个确认按钮的文案（默认「清空」）。 */
  clear_confirm_text?: string;
  /** 回答判定：稳定轮数/轮询间隔/超时 */
  stable_rounds?: number;
  /** 页面就绪 selector 等待超时（默认 20s；慢启动站点可加大） */
  ready_timeout_ms?: number;
  poll_ms?: number;
  answer_timeout_ms?: number;
  /** 人类输入：逐字节奏（ms） */
  typing_min_ms?: number;
  typing_max_ms?: number;
  /** 超过该长度直接粘贴（fill） */
  paste_threshold?: number;
  /** 输入框多个匹配时选面积最大的（AIweb2mcp pick_largest_input） */
  pick_largest_input?: boolean;
  /** 登录态选择器：只按可见性判断 */
  logged_in_selector?: SelectorValue;
  logged_out_selector?: SelectorValue;
  /** 免登录站直接视为已登录 */
  login_free?: boolean;
  /** 回答完成文本信号（如 Kimi「思考已完成」） */
  done_text?: string;
  /**
   * 回答完成 DOM 信号：该 selector 出现在最后一个回答元素之后（compareDocumentPosition），
   * 视为回答结束。用于「生成中没有稳定态」的站点（如 New API 游乐场的「响应时间」）。
   */
  done_selector?: SelectorValue;
  /**
   * 消息发出去后，多少毫秒内站点一个字都没写就算「没开始生成」（0 = 关）。
   * 真机踩过：站点建了个空的回答气泡，我们干等 180s。上游没回/被限流时这个能早 3 分钟报。
   */
  first_answer_timeout_ms?: number;
  /** 无 generating_selector 时的文本稳定轮数 */
  fallback_stable_rounds?: number;
  /** 回答最大长度，超过截断（老项目 answer_max_len） */
  answer_max_len?: number;
  /** 空白归一化（老项目 anchor_normalize） */
  anchor_normalize?: boolean;
  /** 上传卡片/关闭按钮/进行时文案（老项目拖拽上传） */
  upload_chip_selector?: string;
  upload_close_selector?: string;
  upload_busy_markers?: string[];
  captcha_texts?: string[];
  captcha_css?: string[];
  /** 站点允许上传的扩展名（老项目 upload.doc_accept）。 */
  upload_accept?: string[];
  /**
   * 附件上传（照老项目 `upload: {}` 那套抽象）：
   * 文档口 / 图片口分开声明，校验在 `src/upload.ts`（唯一拦截口，开浏览器前就拒）。
   */
  upload?: UploadConfig;
  /** 站点选型维度（深度思考/联网/搜索范围…）。 */
  options?: Record<string, PlatformOptionConfig>;
  /** 联网搜索提示条（点开才有来源面板）。 */
  websearch_bar_selector?: string;
  /** 展开后的来源面板容器。 */
  websearch_content_selector?: string;
  /** 来源面板里的一条（默认 `[class*="reference-popover" i]`）。 */
  websearch_ref_selector?: string;
  /**
   * 消息区里只有最后一个是回答（老项目 last_message_only，如 DeepSeek）。
   * 开了它，每次扫回答只序列化最后一个节点——省时间，也避开把历史气泡当成答案。
   */
  last_message_only?: boolean;
  /** 移除回答区里的噪声节点 */
  exclude_selectors?: string[];
  /**
   * 思考区选择器。配了就把思考区原文取出来，**并入输出 token**（老项目口径：
   * 思考区是输出的一部分，不单列字段）。不配 = 不算，选择器不猜。
   */
  thinking_selectors?: string[];
  /**
   * 弹出安全验证后等人工处理多少秒（0 = 立即报错，默认）。
   * 有头模式下人可以把窗口弄出来手动过验证码，过完这里继续，不用整轮重来。
   */
  captcha_wait_s?: number;
  /**
   * 快速输入：不拟人（不点轨迹、不逐字打），直接 click + fill。
   * 老项目用它给 mock/测试提速；真机别开。
   */
  fast_mode?: boolean;
}

export interface BrowserRuntimeConfig {
  cdp_url: string;
  state_dir: string;
}

export const DEFAULT_UPLOAD_CHIP = '[class*="FileDisplay_container" i], [class*="file-item" i], [class*="fileListRow" i], [class*="fileWrap" i]';
export const DEFAULT_UPLOAD_CLOSE = '[class*="FileDisplay_close" i], [class*="closeIcon" i]';
export const DEFAULT_UPLOAD_BUSY_MARKERS = [
  "上传文档中", "上传中", "内容复杂，努力解析中", "努力解析中", "解析中", "理解文档中", "正在解析", "处理中",
];

export const DEFAULT_PLATFORM: Required<Pick<ChatPlatformConfig,
  "conversation_mode" | "stable_rounds" | "poll_ms" | "answer_timeout_ms" | "first_answer_timeout_ms" |
  "typing_min_ms" | "typing_max_ms" | "paste_threshold" | "captcha_texts" | "captcha_css" | "exclude_selectors" |
  "thinking_selectors" | "captcha_wait_s" | "fast_mode" |
  "pick_largest_input" | "login_free" | "done_text" | "fallback_stable_rounds" | "answer_max_len" |
  "anchor_normalize" | "upload_chip_selector" | "upload_close_selector" | "upload_busy_markers" | "ready_timeout_ms"
>> = {
  conversation_mode: "url",
  ready_timeout_ms: 20_000,
  stable_rounds: 3,
  poll_ms: 80,
  answer_timeout_ms: 90_000,
  // 照抄老项目 data/settings.json：typing_max_len 15 / delay 45~180ms
  typing_min_ms: 45,
  typing_max_ms: 180,
  paste_threshold: 15,
  first_answer_timeout_ms: 20_000,
  pick_largest_input: false,
  login_free: false,
  done_text: "",
  fallback_stable_rounds: 0,
  answer_max_len: 4000,
  anchor_normalize: true,
  upload_chip_selector: DEFAULT_UPLOAD_CHIP,
  upload_close_selector: DEFAULT_UPLOAD_CLOSE,
  upload_busy_markers: DEFAULT_UPLOAD_BUSY_MARKERS,
  captcha_texts: ["安全验证", "拖动滑块", "请完成验证"],
  captcha_css: ['iframe[src*="captcha" i]', 'iframe[src*="verify" i]', 'iframe[src*="geetest" i]', '[class*="captcha" i]'],
  exclude_selectors: [],
  thinking_selectors: [],
  captcha_wait_s: 0,
  fast_mode: false,
};

export function validatePlatformConfig(cfg: ChatPlatformConfig): ChatPlatformConfig {
  if (!cfg.key || !cfg.key.trim()) throw new Error("平台配置 key 不能为空");
  if (!cfg.url) throw new Error(`平台 ${cfg.key} 缺少 url`);
  if (!cfg.page_url_contains) throw new Error(`平台 ${cfg.key} 缺少 page_url_contains`);
  if (selectorCandidates(cfg.input_selector).length === 0) throw new Error(`平台 ${cfg.key} 缺少 input_selector`);
  if (selectorCandidates(cfg.message_selector).length === 0) throw new Error(`平台 ${cfg.key} 缺少 message_selector`);
  if ((cfg.conversation_mode ?? "url") === "url" && (!cfg.conversation_id_pattern || !cfg.conversation_url_fmt)) {
    throw new Error(`平台 ${cfg.key} url 续接模式必须配置 conversation_id_pattern 和 conversation_url_fmt`);
  }
  if ((cfg.conversation_mode ?? "url") === "title" && !cfg.sidebar_item_selector) {
    throw new Error(`平台 ${cfg.key} title 续接模式必须配置 sidebar_item_selector`);
  }
  return cfg;
}

export interface RateLimitConfig {
  max_rounds_per_day?: number;
  ask_interval_min_ms?: number;
  ask_interval_max_ms?: number;
}

export interface AppRuntimeConfig {
  cdp_url?: string;
  state_dir?: string;
  rate_limit?: RateLimitConfig;
  platforms: ChatPlatformConfig[];
}

function parseRateLimit(raw: unknown): RateLimitConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("rate_limit 必须是对象");
  const obj = raw as Record<string, unknown>;
  // 冷却已经废除（失败就报错，不自动停摆）。老配置里还留着这行会让人以为它在生效。
  if (obj.platform_cooldown_s !== undefined) {
    throw new Error("rate_limit.platform_cooldown_s 已废除（没有冷却机制了），把这一行删掉");
  }
  const out: RateLimitConfig = {};
  if (obj.max_rounds_per_day !== undefined) {
    if (typeof obj.max_rounds_per_day !== "number" || !Number.isFinite(obj.max_rounds_per_day) || obj.max_rounds_per_day < 0) {
      throw new Error("rate_limit.max_rounds_per_day 必须是非负数字");
    }
    out.max_rounds_per_day = obj.max_rounds_per_day;
  }
  for (const field of ["ask_interval_min_ms", "ask_interval_max_ms"] as const) {
    const value = obj[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new Error(`rate_limit.${field} 必须是非负数字`);
    }
    out[field] = value;
  }
  return out;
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
    const rateLimit = parseRateLimit(obj.rate_limit);
    return {
      ...(typeof obj.cdp_url === "string" ? { cdp_url: obj.cdp_url } : {}),
      ...(typeof obj.state_dir === "string" ? { state_dir: obj.state_dir } : {}),
      ...(Object.keys(rateLimit).length > 0 ? { rate_limit: rateLimit } : {}),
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
