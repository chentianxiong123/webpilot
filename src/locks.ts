import { AsyncLocalStorage } from "node:async_hooks";

/** 按 key 串行化的异步锁；同 key 排队，不同 key 并行。 */
export class KeyedMutex {
  private tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

/**
 * 浏览器级输入锁（可重入）。老项目实测的两条硬事实：
 *   ① CDP 的鼠标位置是**浏览器全局状态**，两个页面同时动轨迹会互相覆盖坐标
 *   ② 后台 tab 的输入事件会被挂起（拟人轨迹实测从 0.2s 拖到 12.6s）
 * 所以「拟人点击」必须全局串行，跨平台也只有一把锁。
 * 可重入：`send()` 已经持锁时，里面的 `humanClick()` 不再等自己（否则死锁）。
 */
export class ReentrantInputLock {
  private readonly inside = new AsyncLocalStorage<true>();
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.inside.getStore() === true) return await fn();
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await this.inside.run(true, fn);
    } finally {
      release();
    }
  }
}
