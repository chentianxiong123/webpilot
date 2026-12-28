/**
 * 商汤侧边栏操作层（照抄老项目 `AIweb2mcp/core/sensetime_sidebar.py`）。
 *
 * 选择器常量、展开逻辑、枚举、删除都只在这里定义——驱动和脚本共用，
 * 不允许在别处复制这些选择器/坐标。
 */
import type { Page } from "playwright";

export const HIST_ITEM = '[class*="chat-history-item"]';
export const HIST_CONTENT = '[class*="chat-history-item-content"]';
export const HIST_ICONS = '[class*="chat-history-item-icons"]';

/**
 * 展开按钮坐标候选（左上角小箭头，没有稳定选择器）。
 * 按顺序点，以「可见历史标题出现」为准（事件驱动），不以点击成功为准。
 */
export const EXPAND_POINTS: Array<[number, number]> = [[33, 89], [25, 74], [20, 74], [30, 68]];

const POLL_DELAY_MS = 200;

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 侧边栏是否已经展开。
 *
 * 不能拿「有可见标题」当判断：会话删空后列表空着，标题永远不会出现，
 * 旧逻辑会一直按 EXPAND_POINTS 盲点——而 (33,89) 正好压在「发起新对话」上。
 * 用侧栏自己的控件判断：有「发起新对话」按钮 / 搜索框 / 历史列表任一个可见 = 已展开。
 */
export async function isSidebarOpen(page: Page, itemSelector: string = HIST_ITEM): Promise<boolean> {
  const probes = [
    '[class*="sider-add-btn"]',
    '[class*="chat-history-search"]',
    '[class*="chat-history"]',
    itemSelector,
  ];
  for (const sel of probes) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) return true;
  }
  return false;
}

/**
 * 确保侧边栏已展开且历史列表加载完成。
 * 已展开（可见标题已存在）直接返回；折叠时按 EXPAND_POINTS 点左上角展开按钮，
 * 随后等「可见标题出现」，最多 3 轮。
 */
export async function ensureSideOpen(page: Page, itemSelector: string = HIST_ITEM): Promise<boolean> {
  if (await isSidebarOpen(page, itemSelector)) return true;
  for (const [cx, cy] of EXPAND_POINTS) {
    await page.mouse.click(cx, cy).catch(() => undefined);
    for (let i = 0; i < 12; i += 1) {
      if (await isSidebarOpen(page, itemSelector)) return true;
      await sleep(POLL_DELAY_MS);
    }
  }
  return false;
}

/** 侧边栏可见项标题：可见 + 非空 + 按文本去重（虚拟滚动占位除外）。 */
export async function visibleTitles(page: Page, itemSelector: string = HIST_ITEM): Promise<string[]> {
  await ensureSideOpen(page, itemSelector);
  const items = page.locator(itemSelector);
  const n = await items.count();
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < n; i += 1) {
    const el = items.nth(i);
    let txt = "";
    try {
      if (!(await el.isVisible())) continue;
      txt = ((await el.innerText()) ?? "").trim();
    } catch {
      continue;
    }
    if (!txt || seen.has(txt)) continue;
    seen.add(txt);
    out.push(txt);
  }
  return out;
}

/** 当前侧边栏可见会话条目数（含虚拟滚动重复渲染，不去重）。 */
export async function countVisible(page: Page, itemSelector: string = HIST_ITEM): Promise<number> {
  return page.evaluate((sel) => {
    return Array.from(document.querySelectorAll(sel)).filter(
      (e) => (e as HTMLElement).offsetParent !== null,
    ).length;
  }, itemSelector);
}

/**
 * 删一条标题匹配（kw 为空=首条）的会话。
 *
 * 返回明确状态：'deleted' / 'no-item' / 'no-del-icon' / 'confirm=no-dialog' /
 * 'confirm=no-ok-btn'。不静默假成功。
 *
 * 删除图标容器默认隐藏（hover 才显形），DOM 坐标点不到 → 照老项目走
 * JS dispatchEvent 点 svg[2]，再点确认框「确定」。
 */
export async function deleteOne(
  page: Page,
  kw: string,
  itemSelector: string = HIST_ITEM,
  contentSelector: string = HIST_CONTENT,
  iconsSelector: string = HIST_ICONS,
): Promise<string> {
  const r = await page.evaluate(
    ({ kw: keyword, itemSel, contentSel, iconsSel }) => {
      const items = Array.from(document.querySelectorAll(itemSel)).filter(
        (e) => (e as HTMLElement).offsetParent !== null,
      );
      const titleOf = (e: Element): string => {
        const c = e.querySelector(contentSel) as HTMLElement | null;
        const el = e as HTMLElement;
        return (c ? c.innerText || "" : el.innerText || "").trim();
      };
      const it = keyword ? items.find((e) => titleOf(e).includes(keyword)) : items[0];
      if (!it) return "no-item";
      const icons = it.querySelector(iconsSel);
      const svgs = icons ? Array.from(icons.querySelectorAll("svg")) : [];
      if (svgs.length < 3) return "no-del-icon";
      svgs[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      return "clicked";
    },
    { kw, itemSel: itemSelector, contentSel: contentSelector, iconsSel: iconsSelector },
  );
  if (r !== "clicked") return r;
  await sleep(1200); // 删除弹窗渲染过渡
  const c = await page.evaluate(() => {
    const dlg = document.querySelector(
      '[class*="ant-modal"], [class*="modal" i], [class*="confirm" i], [role="dialog"]',
    );
    if (!dlg) return "no-dialog";
    const norm = (b: Element): string =>
      ((b as HTMLElement).innerText || "").trim().replace(/\s/g, "");
    const ok = Array.from(dlg.querySelectorAll("button")).find((b) => norm(b) === "确定");
    if (!ok) return "no-ok-btn";
    ok.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    return "confirmed";
  });
  if (c !== "confirmed") {
    await page.evaluate(() => {
      const dlg = document.querySelector(
        '[class*="ant-modal"], [class*="confirm" i], [role="dialog"]',
      );
      if (dlg) {
        const cancel = Array.from(dlg.querySelectorAll("button")).find(
          (b) => ((b as HTMLElement).innerText || "").trim().replace(/\s/g, "") === "取消",
        );
        if (cancel) cancel.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      }
    });
    return `confirm=${c}`;
  }
  await sleep(1000); // 删除后列表刷新过渡
  return "deleted";
}
