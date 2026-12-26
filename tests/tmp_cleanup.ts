/**
 * 测试收尾：Chrome 的 user-data-dir 要等进程真退干净再删。
 *
 * 直接 SIGKILL 完就 `rm -rf`，Chrome 的子进程（zygote / GPU / renderer）还在写，
 * 会把目录重新建出来——跑几十次测试，/tmp 里就攒一堆 `webpilot-e2e-chrome-XXXX` 空壳。
 */
import { rm, stat } from "node:fs/promises";
import type { ChildProcess } from "node:child_process";

/** 杀掉 Chrome 并等它真退出（不是 kill 完就走）。 */
export async function killChrome(chrome: ChildProcess | null): Promise<void> {
  if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 3000);
    chrome.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    chrome.kill("SIGKILL");
  });
}

/** 删目录：子进程可能还在补写，重试几次，确认真没了就返回。 */
export async function removeDir(dir: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    const exists = await stat(dir).then(() => true, () => false);
    if (!exists) return;
  }
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}
