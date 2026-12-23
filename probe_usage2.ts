import { chromium } from "playwright";
const b = await chromium.connectOverCDP("http://127.0.0.1:9222");
const ctx = b.contexts()[0]!;
const page = ctx.pages().find((p) => p.url().includes("/playground"))!;
const cdp = await ctx.newCDPSession(page);
await cdp.send("Network.enable");
const reqIds = new Set<string>();
cdp.on("Network.responseReceived", (e) => {
  if (!e.response.url.includes("/pg/chat/")) return;
  reqIds.add(e.requestId);
  console.log("HIT", e.response.url, e.response.status, e.response.mimeType);
});
cdp.on("Network.loadingFinished", async (e) => {
  if (!reqIds.has(e.requestId)) return;
  try {
    const r = await cdp.send("Network.getResponseBody", { requestId: e.requestId });
    const text = r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body;
    console.log("BODY len", text.length);
    const m = text.match(/\{[^\n]*"usage"[^\n]*\}/g) || text.match(/"usage"\s*:\s*\{[^}]*\}/g) || [];
    console.log("usage 片段:", JSON.stringify(m).slice(0, 600));
    console.log("tail:", text.slice(-500));
  } catch (err) { console.log("body err", (err as Error).message); }
});
await page.fill('textarea[name="message"]', "只回复两个字：收到");
await page.keyboard.press("Enter");
await page.waitForTimeout(25000);
await b.close();
