import type { Page } from "playwright";

/**
 * 等回答：**整段状态机放在页面里**，Node 只 await 一个 Promise。
 *
 * 这套是从老项目 AIweb2mcp `core/async_driver.py` 的 `_OBSERVER_TICK_JS` /
 * `_WAIT_PROMISE_JS` 搬来的（真机踩出来的，不是设计出来的）：
 *
 * - **纯事件驱动**：MutationObserver 只在 DOM 变化时推进；判稳用**单次定时器**
 *   （每次变化后只调度一个到点的复查，不跑固定心跳）。后台 tab 的 rAF 会被挂起，
 *   所以不用 rAF。资源开销只在真的等回答那段时间、且只在 DOM 变化时产生。
 * - **DOM 锚定**：先把本轮 prompt 在用户区找到（`sawPrompt`），本轮回答 = 锚点**之后**的节点。
 *   多轮续接时页面里躺着上一轮的答案，不锚定就会拿旧答案冒充本轮（老项目 Kimi 串轮实测根因）。
 * - **只认可见节点**：智谱每轮两个 markdown 容器（隐藏的思考块 + 正式回答），
 *   隐藏的不算回答，否则完成判定会拿到思考过程。
 * - **占位文本不算完成**：`思考中 / 正在思考 / 正在执行 / 生成中` 开头的不是答案。
 * - **生成信号消失也要稳定够久**：信号消失那一刻正文往往刚开始写（老项目实测只拿到半句）。
 * - **完成文本只认本轮卡片**：老轮次的「思考已完成」躺在 body 里，按 body 差分判必误触发。
 * - **验证码优先**：命中就立刻返回，让 Node 侧抛 `CaptchaError`（不继续等一个永远不来的回答）。
 *
 * Node 侧不轮询、不每 80ms 序列化一遍整段回答；完成后只读一次最终文本。
 */

export interface PageWaitConfig {
  /** 消息节点选择器（必填）。 */
  messageSelector: string;
  /** 回答卡选择器（可选）。配了就以回答卡为节点域，基线按卡计数。 */
  answerSelector?: string;
  /** 用户消息选择器（可选）。配了就按用户区精确匹配本轮 prompt，并做 DOM 锚定。 */
  userSelector?: string;
  /** 生成中信号（任一匹配元素可见即算在生成）。 */
  generatingSelector?: string;
  /** 要剔除的噪声节点。 */
  excludeSelectors?: string[];
  /** 验证码 CSS 选择器（逗号分隔）。 */
  captchaCss?: string;
  /** 验证码文案。 */
  captchaTexts?: string[];
  /** 本轮 prompt 的归一化变体（折叠空白 / 再剥行首 markdown 标记）：站点会改写文本。 */
  promptVariants: string[];
  /** 发送前的用户行数：行数增长比文本比对可靠得多（真机踩过死等超时）。 */
  userRowBaseline: number;
  /** 完成文本信号（如 Kimi「思考已完成」）。 */
  doneText?: string;
  /** 连续稳定轮数。 */
  needStable: number;
  /** 文本安静够多久才算完成（毫秒）。按帧数数会把中间态当答案。 */
  settleMs: number;
  /**
   * 消息进会话后多久还一个字都没有就算「没开始生成」（0 = 关）。
   * 站点可能只开了个空回答气泡（真机踩过），没有这个只能等满 answer_timeout。
   */
  firstAnswerMs?: number;
}

export interface PageWaitResult {
  state: "done" | "captcha" | "timeout" | "no_start";
  /** 稳定判定时看到的最后文本（诊断用；最终答案由 Node 侧重新读一次）。 */
  text: string;
  /** 是否看到过生成信号。 */
  sawGenerating: boolean;
  /** 是否确认本轮 prompt 已进会话。 */
  sawPrompt: boolean;
  elapsedMs: number;
}

/** 装状态机（每轮一次）。 */
export const WAIT_INIT_JS = String.raw`(cfg) => {
  window.__wpWait = { cfg, state: { last: '', since: 0, sawGen: false, sawPrompt: false,
    anchor: null, baselineCount: -1, baselineLast: '' } };
}`;

/**
 * 推进一帧。返回 'done' / 'captcha' / false。
 * 所有判据都在页面里算，Node 侧零开销。
 */
export const WAIT_TICK_JS = String.raw`() => {
  const w = window.__wpWait;
  if (!w) return false;
  const c = w.cfg, st = w.state;
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const visible = (e) => {
    const s = getComputedStyle(e);
    return s.display !== 'none' && s.visibility !== 'hidden' && e.offsetParent !== null;
  };

  // 1. 验证码优先：命中立刻返回，Node 侧抛 CaptchaError
  if (c.captchaCss) {
    for (const e of document.querySelectorAll(c.captchaCss)) if (visible(e)) return 'captcha';
  }
  if (c.captchaTexts && c.captchaTexts.length) {
    const body = norm(document.body ? document.body.innerText : '');
    if (c.captchaTexts.some((t) => body.includes(t))) return 'captcha';
  }

  if (!c.messageSelector) return false;
  const nodes = [...document.querySelectorAll(c.messageSelector)];
  const ansNodes = c.answerSelector ? [...document.querySelectorAll(c.answerSelector)] : [];
  const visAns = ansNodes.filter((e) => e.offsetWidth > 0 && e.offsetHeight > 0
    && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden');
  const pool = c.answerSelector ? (visAns.length ? visAns : ansNodes) : nodes;

  // 2. 发送确认：本轮 prompt 真的进了会话，才允许判完成（绝不拿旧节点判稳）
  if (!st.firstSeenAt) st.firstSeenAt = Date.now();
  if (!st.sawPrompt) {
    const variants = (c.promptVariants || []).filter(Boolean);
    const rows = c.userSelector ? [...document.querySelectorAll(c.userSelector)] : [];
    let ok = false;
    if (rows.length > c.userRowBaseline) ok = true;              // 行数增长：最可靠
    if (!ok && variants.length) {                                 // 文本比对只作兜底
      ok = c.userSelector
        ? rows.some((e) => { const t = norm(e.innerText); return variants.some((v) => t === v || t.includes(v)); })
        : nodes.some((e) => { const t = norm(e.innerText); return variants.some((v) => t.includes(v)); });
    }
    if (!ok) return false;
    st.anchor = rows.length ? rows[rows.length - 1] : null; // DOM 锚定：本轮回答 = 锚点之后的节点
    st.sawPrompt = true;
    st.baselineCount = Math.max(0, pool.length - 1);
    st.baselineLast = st.baselineCount > 0 ? norm(pool[st.baselineCount - 1].innerText) : '';
    st.last = ''; st.since = 0; st.sawGen = false;
  }

  // 3. 本轮回答节点：锚定优先，否则按基线计数往后取
  const freshPool = pool.length ? pool : nodes;
  let fresh;
  if (st.anchor) {
    // DOCUMENT_POSITION_FOLLOWING = 4：只取锚点之后的节点，旧卡永不冒充本轮
    fresh = freshPool.filter((n) => (st.anchor.compareDocumentPosition(n) & 4));
    if (!fresh.length) return false;
  } else {
    fresh = freshPool.slice(Math.max(0, st.baselineCount));
  }
  const lastNode = fresh[fresh.length - 1];
  if (!lastNode) return false;
  const strip = (n) => {
    const x = n.cloneNode(true);
    if (c.excludeSelectors && c.excludeSelectors.length) {
      for (const sel of c.excludeSelectors) {
        try { x.querySelectorAll(sel).forEach((e) => e.remove()); } catch {}
      }
    }
    return norm(x.innerText);
  };
  const joined = fresh.map(strip).join(' | ');
  const lastText = strip(lastNode);
  // 只把 prompt 原样复读出来，不算回答
  if (joined && norm(joined) === norm(c.prompt)) return false;
  if (!lastText) return false;

  // 4. 代码块外壳：容器里有短标签、但没有代码正文 → 继续等
  //    （真机实测：气泡创建瞬间只有语言标签 "bash"，几十毫秒后正文才进 DOM）
  // 代码块外壳（只有语言标签、正文还没渲染）不能当答案。
  // 但不能无限等：短命令的完整代码块也可能只有十几个字符，跟外壳长得一样，
  // 所以最多扣 5 秒，之后认它。
  if (!lastNode.querySelector('pre, .cm-content') && (Date.now() - (st.firstSeenAt || Date.now())) < 5000) {
    for (const el of [...lastNode.querySelectorAll('*')]) {
      const cls = typeof el.className === 'string' ? el.className : '';
      if (!/code|cm-|editor|highlight/i.test(cls)) continue;
      if ((el.textContent || '').trim().length > 32) continue;
      if (el.querySelector('pre, .cm-content')) continue;
      const leaves = [...el.querySelectorAll('*')].filter((child) => child.children.length === 0);
      const labelOnly = leaves.length > 0
        && leaves.every((leaf) => /^[A-Za-z0-9+#._-]{1,16}$/.test((leaf.textContent || '').trim()));
      if (labelOnly) return false;
    }
  }

  // 5. 完成文本信号：只认本轮卡片（老轮次的完成文本躺在 body 里，差分判必误触发）
  if (c.doneText && fresh.map(strip).join(' | ').includes(c.doneText)) return 'done';

  // 6. 占位文本（思考中/正在执行）不是答案
  if (/^(思考中|正在思考|正在执行|生成中)/.test(lastText)) { st.since = 0; st.last = ''; return false; }

  // 7. 生成中：任一匹配元素**可见**才算（页面前面常有常驻隐藏的 loading）
  let gen = false;
  if (c.generatingSelector) {
    for (const e of document.querySelectorAll(c.generatingSelector)) {
      if (visible(e)) { gen = true; break; }
    }
  }
  // 生成中：清掉静默起点（st.last 置空），信号消失后从那一刻重新开始计 settleMs
  if (gen) { st.sawGen = true; st.since = 0; st.last = ''; return false; }

  // 8. 没有新节点（流式追加同一个节点）时，必须见过生成信号或文本已变，否则还是旧答案
  const changedSinceBaseline = lastText !== (st.baselineLast || '');
  if (fresh.length === 0 && !st.sawGen && !changedSinceBaseline) return false;

  // 文本变了就重置静默计时；文本没变时 st.last/st.since 保持（由事件驱动调用方按 settleMs 复查）
  if (lastText !== st.last) { st.last = lastText; st.since = Date.now(); }

  // 稳定按**时间**算（settleMs = poll_ms × stable_rounds）：单纯按次数会把中间态当答案
  if (lastText && st.since > 0 && Date.now() - st.since >= c.settleMs) return 'done';
  return false;
}`;

/**
 * 等一个结果：**纯事件驱动**。
 * - MutationObserver 在 DOM 变化时立刻推进一帧；
 * - 每次推进后只调度**一个**单次定时器，到「静默够 settleMs」的时刻复查一次判稳；
 * - 空闲超时也是一次单次定时器（有 DOM 变化就重置）。
 * 不跑固定心跳；没变化就什么都不跑。
 */
export const WAIT_PROMISE_JS = String.raw`([idleTimeoutMs, tickSrc]) => new Promise((resolve) => {
  const tick = eval('(' + tickSrc + ')');
  const cfg = (window.__wpWait && window.__wpWait.cfg) || {};
  const settleMs = Math.max(20, cfg.settleMs || 200);
  const start = Date.now();
  const st = (window.__wpWait && window.__wpWait.state) || {};
  let finished = false;
  let idleTimer = null;
  let settleTimer = null;
  let firstTimer = null;
  const finish = (v) => {
    if (finished) return;
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (settleTimer) clearTimeout(settleTimer);
    clearTimeout(hardTimer);
    if (firstTimer) clearTimeout(firstTimer);
    obs.disconnect();
    resolve({ state: v, text: st.last || '', sawGenerating: !!st.sawGen,
              sawPrompt: !!st.sawPrompt, elapsedMs: Date.now() - start });
  };
  // 绝对上限：页面要是有一直在变的元素（相对时间之类），空闲计时器永远不触发。
  const hardTimer = setTimeout(() => finish('timeout'), idleTimeoutMs);
  // 消息进会话了，但站点一个字都没写（只开了个空气泡）→ 早报，别等满 answer_timeout。
  const firstMs = Math.max(0, cfg.firstAnswerMs || 0);
  firstTimer = firstMs > 0 ? setTimeout(() => {
    if (finished) return;
    if (!st.sawPrompt) return;              // 消息都没锚到，交给超时那条路
    const started = !!st.sawGen || !!((st.last || '').trim());
    if (!started) finish('no_start');
  }, firstMs) : null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (finished) return;
      let out = false;
      try { out = tick(); } catch (e) {
        finish('error:' + (e && e.message ? e.message : String(e))); return;
      }
      if (out === 'done' || out === 'captcha') { finish(out); return; }
      finish('timeout');
    }, idleTimeoutMs);
  };
  const frame = () => {
    if (finished) return;
    let out = false;
    try { out = tick(); } catch (e) {
      finish('error:' + (e && e.message ? e.message : String(e))); return;
    }
    if (out === 'done' || out === 'captcha') { finish(out); return; }
    // 到点复查判稳：按 since 算还差多久，只调度一次
    if (settleTimer) clearTimeout(settleTimer);
    const since = st.since || Date.now();
    const wait = Math.max(20, Math.min(settleMs, settleMs - (Date.now() - since)));
    settleTimer = setTimeout(frame, wait);
  };
  const obs = new MutationObserver(() => {
    if (finished) return;
    armIdle();
    frame();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
  armIdle();
  frame();
})`;

// Playwright 传字符串只当表达式求值（不会调用），所以这里在 Node 侧 eval 成真函数再传进去。
const initFn = eval(WAIT_INIT_JS) as (cfg: PageWaitConfig) => void;
const waitFn = eval(WAIT_PROMISE_JS) as (args: (string | number)[]) => Promise<PageWaitResult>;

/* ---------- 流式（增量）版本 ---------- */

export interface PageStreamConfig extends PageWaitConfig {
  /** 思考区选择器（可选）。配了就把思考文本也增量吐出来。 */
  thinkingSelector?: string;
  /**
   * 已经确认发出去了（`send()` 校验过新气泡），等待阶段不用再自己判一遍。
   * 站点的「发出去了没有」判据很脆：虚拟化会删旧气泡（条数不变）、
   * 带代码块的消息渲染后文字跟原文差很远（变体匹配不上）。
   */
  assumeSent?: boolean;
}

export interface PageStreamResult {
  state: "done" | "captcha" | "timeout" | "no_start";
  /** 稳定判定时看到的思考区全文。 */
  thinking: string;
  /** 稳定判定时看到的回答区全文。 */
  answer: string;
  sawGenerating: boolean;
  sawPrompt: boolean;
  elapsedMs: number;
}

/** 装流式状态机（每轮一次）。 */
export const WAIT_STREAM_INIT_JS = String.raw`(cfg) => {
  const st = { lastThinking: '', lastAnswer: '', since: 0,
    sawGen: false, sawPrompt: false, anchor: null, baselineCount: -1, baselineLast: '', firstSeenAt: Date.now() };
  // send() 已经确认新气泡出现：直接认定「发出去了」，锚点钉在最后一个用户气泡上。
  if (cfg.assumeSent) {
    const rows = cfg.userSelector ? Array.from(document.querySelectorAll(cfg.userSelector)) : [];
    const pool = cfg.answerSelector ? Array.from(document.querySelectorAll(cfg.answerSelector))
      : Array.from(document.querySelectorAll(cfg.messageSelector || ''));
    st.sawPrompt = true;
    st.anchor = rows.length ? rows[rows.length - 1] : null;
    st.baselineCount = pool.length;
    st.baselineLast = pool.length ? (pool[pool.length - 1].innerText || '').replace(/\s+/g, ' ').trim() : '';
  }
  window.__wpStream = { cfg, state: st };
}`;

/**
 * 流式推进一帧。返回 { thinking, answer, state }：
 * - thinking/answer 是**当前累计全文**（Node 侧自己 diff 出增量）
 * - state: 'running' / 'done' / 'captcha'
 * 信号点：MutationObserver 变化才推进；文本变化才重置静默计时。
 */
export const WAIT_STREAM_TICK_JS = String.raw`() => {
  const w = window.__wpStream;
  if (!w) return { thinking: '', answer: '', state: 'running' };
  const c = w.cfg, st = w.state;
  const norm = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const visible = (e) => {
    const s = getComputedStyle(e);
    return s.display !== 'none' && s.visibility !== 'hidden' && e.offsetParent !== null;
  };

  if (c.captchaCss) {
    for (const e of document.querySelectorAll(c.captchaCss)) if (visible(e)) return { thinking: '', answer: '', state: 'captcha' };
  }
  if (c.captchaTexts && c.captchaTexts.length) {
    const body = norm(document.body ? document.body.innerText : '');
    if (c.captchaTexts.some((t) => body.includes(t))) return { thinking: '', answer: '', state: 'captcha' };
  }

  if (!c.messageSelector) return { thinking: '', answer: '', state: 'running' };
  const nodes = [...document.querySelectorAll(c.messageSelector)];
  const ansNodes = c.answerSelector ? [...document.querySelectorAll(c.answerSelector)] : [];
  const visAns = ansNodes.filter((e) => e.offsetWidth > 0 && e.offsetHeight > 0
    && getComputedStyle(e).display !== 'none' && getComputedStyle(e).visibility !== 'hidden');
  const pool = c.answerSelector ? (visAns.length ? visAns : ansNodes) : nodes;

  if (!st.sawPrompt) {
    const variants = (c.promptVariants || []).filter(Boolean);
    const rows = c.userSelector ? [...document.querySelectorAll(c.userSelector)] : [];
    let ok = false;
    if (rows.length > c.userRowBaseline) ok = true;
    if (!ok && variants.length) {
      ok = c.userSelector
        ? rows.some((e) => { const t = norm(e.innerText); return variants.some((v) => t === v || t.includes(v)); })
        : nodes.some((e) => { const t = norm(e.innerText); return variants.some((v) => t.includes(v)); });
    }
    if (!ok) return { thinking: '', answer: '', state: 'running' };
    st.anchor = rows.length ? rows[rows.length - 1] : null;
    st.sawPrompt = true;
    st.baselineCount = Math.max(0, pool.length - 1);
    st.baselineLast = st.baselineCount > 0 ? norm(pool[st.baselineCount - 1].innerText) : '';
    st.lastThinking = ''; st.lastAnswer = ''; st.since = 0; st.sawGen = false;
    st.firstSeenAt = Date.now();
  }

  const freshPool = pool.length ? pool : nodes;
  let fresh;
  if (st.anchor) {
    fresh = freshPool.filter((n) => (st.anchor.compareDocumentPosition(n) & 4));
    if (!fresh.length) return { thinking: '', answer: '', state: 'running' };
  } else {
    fresh = freshPool.slice(Math.max(0, st.baselineCount));
  }
  const lastNode = fresh[fresh.length - 1];
  if (!lastNode) return { thinking: '', answer: '', state: 'running' };
  const strip = (n) => {
    const x = n.cloneNode(true);
    if (c.excludeSelectors && c.excludeSelectors.length) {
      for (const sel of c.excludeSelectors) {
        try { x.querySelectorAll(sel).forEach((e) => e.remove()); } catch {}
      }
    }
    return norm(x.innerText);
  };
  const joined = fresh.map(strip).join(' | ');
  const lastText = strip(lastNode);
  if (joined && norm(joined) === norm(c.prompt)) return { thinking: '', answer: '', state: 'running' };
  if (!lastText) return { thinking: '', answer: '', state: 'running' };

  if (!lastNode.querySelector('pre, .cm-content')) {
    for (const el of [...lastNode.querySelectorAll('*')]) {
      const cls = typeof el.className === 'string' ? el.className : '';
      if (!/code|cm-|editor|highlight/i.test(cls)) continue;
      if ((el.textContent || '').trim().length > 32) continue;
      if (el.querySelector('pre, .cm-content')) continue;
      const leaves = [...el.querySelectorAll('*')].filter((child) => child.children.length === 0);
      const labelOnly = leaves.length > 0
        && leaves.every((leaf) => /^[A-Za-z0-9+#._-]{1,16}$/.test((leaf.textContent || '').trim()));
      if (labelOnly) return { thinking: '', answer: '', state: 'running' };
    }
  }

  if (c.doneText && fresh.map(strip).join(' | ').includes(c.doneText)) {
    return { thinking: st.lastThinking, answer: lastText, state: 'done' };
  }
  if (/^(思考中|正在思考|正在执行|生成中)/.test(lastText)) { st.since = 0; st.lastAnswer = ''; return { thinking: '', answer: '', state: 'running' }; }

  let gen = false;
  if (c.generatingSelector) {
    for (const e of document.querySelectorAll(c.generatingSelector)) {
      if (visible(e)) { gen = true; break; }
    }
  }
  if (gen) { st.sawGen = true; st.since = 0; st.lastAnswer = ''; st.lastThinking = ''; return { thinking: '', answer: '', state: 'running' }; }

  const changedSinceBaseline = lastText !== (st.baselineLast || '');
  if (fresh.length === 0 && !st.sawGen && !changedSinceBaseline) return { thinking: '', answer: '', state: 'running' };

  // 思考区：在本轮回答卡里找 thinking 节点
  let thinkingText = '';
  if (c.thinkingSelector) {
    for (const sel of c.thinkingSelector.split(',')) {
      const found = lastNode.querySelectorAll(sel.trim());
      if (found.length) {
        thinkingText = [...found].map((e) => norm((e).innerText)).join('\n');
        break;
      }
    }
  }

  if (lastText !== st.lastAnswer) { st.lastAnswer = lastText; st.since = Date.now(); }
  if (thinkingText !== st.lastThinking) { st.lastThinking = thinkingText; st.since = Date.now(); }

  if (lastText && st.since > 0 && Date.now() - st.since >= c.settleMs) {
    return { thinking: thinkingText, answer: lastText, state: 'done' };
  }
  return { thinking: thinkingText, answer: lastText, state: 'running' };
}`;

/**
 * 流式等待：MutationObserver 驱动，每次变化把当前累计 thinking/answer 全文
 * 通过 `window.__wpStreamEmit` 吐给 Node 侧（Node 用 exposeFunction 注册）。
 * 稳定时间到 → resolve。空闲超时 → timeout。
 */
export const WAIT_STREAM_PROMISE_JS = String.raw`([idleTimeoutMs, tickSrc]) => new Promise((resolve) => {
  const tick = eval('(' + tickSrc + ')');
  const cfg = (window.__wpStream && window.__wpStream.cfg) || {};
  const settleMs = Math.max(20, cfg.settleMs || 200);
  const start = Date.now();
  const st = (window.__wpStream && window.__wpStream.state) || {};
  let finished = false;
  let idleTimer = null;
  let settleTimer = null;
  let firstTimer = null;
  const emit = (thinking, answer) => {
    if (typeof window.__wpStreamEmit === 'function') {
      try { window.__wpStreamEmit({ thinking, answer }); } catch {}
    }
  };
  const finish = (v) => {
    if (finished) return;
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    if (settleTimer) clearTimeout(settleTimer);
    if (firstTimer) clearTimeout(firstTimer);
    obs.disconnect();
    resolve({ state: v, thinking: st.lastThinking || '', answer: st.lastAnswer || '',
              sawGenerating: !!st.sawGen, sawPrompt: !!st.sawPrompt, elapsedMs: Date.now() - start });
  };
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (finished) return;
      let out = null;
      try { out = tick(); } catch (e) {
        finish('error:' + (e && e.message ? e.message : String(e))); return;
      }
      if (out.state === 'done' || out.state === 'captcha') { finish(out.state); return; }
      finish('timeout');
    }, idleTimeoutMs);
  };
  const frame = () => {
    if (finished) return;
    let out = null;
    try { out = tick(); } catch (e) {
      finish('error:' + (e && e.message ? e.message : String(e))); return;
    }
    if (out.state === 'done' || out.state === 'captcha') { finish(out.state); return; }
    emit(out.thinking, out.answer);
    if (settleTimer) clearTimeout(settleTimer);
    const since = st.since || Date.now();
    const wait = Math.max(20, Math.min(settleMs, settleMs - (Date.now() - since)));
    settleTimer = setTimeout(frame, wait);
  };
  const obs = new MutationObserver(() => {
    if (finished) return;
    armIdle();
    frame();
  });
  obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true });
  // 消息进会话了，但站点一个字都没写（只开了个空气泡）→ 早报，别等满 answer_timeout。
  const firstMs = Math.max(0, cfg.firstAnswerMs || 0);
  firstTimer = firstMs > 0 ? setTimeout(() => {
    if (finished) return;
    if (!st.sawPrompt) return;
    const started = !!st.sawGen || !!((st.lastAnswer || '').trim()) || !!((st.lastThinking || '').trim());
    if (!started) finish('no_start');
  }, firstMs) : null;
  armIdle();
  frame();
})`;

/** 装上状态机（每轮一次）。 */
export async function installWait(page: Page, cfg: PageWaitConfig): Promise<void> {
  await page.evaluate(initFn, cfg);
}

/** 等一个结果；空闲 `idleTimeoutMs` 没有 DOM 变化就算超时。 */
export async function awaitAnswer(page: Page, idleTimeoutMs: number): Promise<PageWaitResult> {
  return await page.evaluate(waitFn, [idleTimeoutMs, WAIT_TICK_JS]);
}

const streamInitFn = eval(WAIT_STREAM_INIT_JS) as (cfg: PageStreamConfig) => void;
const streamWaitFn = eval(WAIT_STREAM_PROMISE_JS) as (args: (string | number)[]) => Promise<PageStreamResult>;

/** 装上流式状态机（每轮一次）。 */
export async function installStreamWait(page: Page, cfg: PageStreamConfig): Promise<void> {
  await page.evaluate(streamInitFn, cfg);
}

/** 等一个结果（流式）；增量通过 `window.__wpStreamEmit` 吐给 Node 侧。 */
export async function awaitAnswerStream(page: Page, idleTimeoutMs: number): Promise<PageStreamResult> {
  return await page.evaluate(streamWaitFn, [idleTimeoutMs, WAIT_STREAM_TICK_JS]);
}
