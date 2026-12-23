/** 跨进程状态文件锁 + 原子写。多个 serve 进程共用同一 state_dir 时不互相覆盖。 */
import { mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface FileMutexOptions {
  timeoutMs?: number;
  /** 锁文件超过这个时间没更新就当残留锁清理（进程崩了留下的）。 */
  staleMs?: number;
  retryMs?: number;
}

export class FileMutex {
  private readonly lockPath: string;
  private readonly timeoutMs: number;
  private readonly staleMs: number;
  private readonly retryMs: number;

  constructor(lockPath: string, opts: FileMutexOptions = {}) {
    this.lockPath = lockPath;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.staleMs = opts.staleMs ?? 10_000;
    this.retryMs = opts.retryMs ?? 15;
  }

  private async tryAcquire(): Promise<boolean> {
    await mkdir(dirname(this.lockPath), { recursive: true });
    try {
      const handle = await open(this.lockPath, "wx");
      await handle.writeFile(`${process.pid} ${Date.now()}\n`, "utf8");
      await handle.close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // 残留锁：持有者崩了，超过 staleMs 没动过就清掉重抢
      try {
        const info = await stat(this.lockPath);
        if (Date.now() - info.mtimeMs > this.staleMs) await unlink(this.lockPath).catch(() => undefined);
      } catch {
        // 锁文件已经消失，下一轮直接重试
      }
      return false;
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    while (!(await this.tryAcquire())) {
      if (Date.now() - startedAt > this.timeoutMs) throw new Error(`获取文件锁超时: ${this.lockPath}`);
      await sleep(this.retryMs);
    }
    try {
      return await fn();
    } finally {
      await unlink(this.lockPath).catch(() => undefined);
    }
  }
}

/** 先写临时文件再 rename：读方永远看不到写了一半的 JSON。 */
export async function atomicWriteFile(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await writeFile(tmp, data, "utf8");
  await rename(tmp, path);
}
