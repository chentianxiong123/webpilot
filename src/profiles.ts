/**
 * Chrome profile 管理：列出/创建/检查 + 生成启动参数，绝不删除用户数据。
 *
 * 膨胀控制照搬老项目 `docs/profile-bloat.md` 的最终方案：**缓存物理隔离**，不删缓存。
 * - `--disk-cache-dir` 把 HTTP Cache 和 Code Cache 一起挪出登录态 profile（Chromium 内部两者共用 backend）
 * - 目录优先用 tmpfs（`/dev/shm`，写内存不写盘、重启自清），没有就退回 `<root>/cache`
 * - `--disk-cache-size` 给独立缓存目录加上限，防它自己无限长
 *
 * 用户已否决"删缓存"方案（删了浏览器一跑又写回来 = 刷盘，还有 profile 损坏风险），
 * 所以这里**没有任何清理逻辑**，`remove()` 也明确拒绝。
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { statfsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { BrowserError } from "./errors.ts";

/** 独立缓存目录上限（KB，Chrome 参数单位就是 KB）。64MB 足够，防独立目录无限长。 */
export const DEFAULT_CACHE_SIZE_KB = 65_536;
/** tmpfs 至少要这么大才用（太小会和别的东西抢内存）。 */
const TMPFS_MIN_BYTES = 1024 ** 3;

/**
 * 缓存目录（与登录态 profile 物理隔离）：
 *   1. 环境变量 `WEBPILOT_CACHE_DIR` 强制覆盖
 *   2. `/dev/shm/webpilot-cache`（tmpfs：不写盘、重启自清，缓存本来可再生）
 *   3. 退回 `<profiles 根>/cache`（gitignored，不污染登录态）
 */
export function resolveCacheDir(profilesRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const forced = (env.WEBPILOT_CACHE_DIR ?? "").trim();
  if (forced) return resolve(forced);
  try {
    const info = statfsSync("/dev/shm");
    if (info.bsize * info.blocks >= TMPFS_MIN_BYTES) return "/dev/shm/webpilot-cache";
  } catch {
    // 没有 /dev/shm（macOS 等）：退回磁盘
  }
  return join(resolve(profilesRoot), "cache");
}

export interface ProfileInfo {
  name: string;
  path: string;
  size_bytes: number;
  is_dir: boolean;
}

const NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

export class ProfileManager {
  readonly root: string;

  constructor(root: string) {
    if (!root) throw new BrowserError("缺少 profiles 目录");
    this.root = resolve(root);
  }

  validateName(name: string): string {
    if (!NAME_RE.test(name)) throw new BrowserError(`非法 profile 名称: ${name}`);
    return name;
  }

  pathFor(name: string): string {
    return join(this.root, this.validateName(name));
  }

  async list(): Promise<ProfileInfo[]> {
    await mkdir(this.root, { recursive: true });
    const entries = await readdir(this.root, { withFileTypes: true });
    const out: ProfileInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      out.push(await this.inspect(entry.name));
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async create(name: string): Promise<ProfileInfo> {
    const path = this.pathFor(name);
    await mkdir(path, { recursive: true });
    return await this.inspect(name);
  }

  async inspect(name: string): Promise<ProfileInfo> {
    const path = this.pathFor(name);
    const info = await stat(path).catch(() => null);
    if (!info || !info.isDirectory()) throw new BrowserError(`profile 不存在: ${name}`);
    return { name, path, size_bytes: await dirSize(path), is_dir: true };
  }

  /** 明确禁止删除：用户数据不可自动清理。 */
  async remove(_name: string): Promise<never> {
    throw new BrowserError("拒绝删除 profile：用户登录态/浏览器数据不可自动清理");
  }

  /** 这个 profiles 根目录对应的独立缓存目录。 */
  cacheDir(): string {
    return resolveCacheDir(this.root);
  }

  /** 只生成启动参数；不会自动清理/重建 profile。 */
  launchArgs(name: string, port: number, options: ChromeLaunchOptions = {}): string[] {
    return buildChromeLaunchArgs(this.pathFor(name), port, { ...options, profileRoot: this.root });
  }

  /** 启动用户自有 Chrome（独立 user-data-dir + CDP 端口），不操作现有 tab。 */
  async launch(name: string, port: number, options: ChromeLaunchOptions = {}): Promise<ChromeLaunchResult> {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BrowserError(`非法 CDP 端口: ${port}`);
    const profile = await this.inspect(name);
    const binary = options.binary ?? process.env.CHROME_PATH ?? "/usr/bin/google-chrome";
    await assertProfileFree(profile.path);
    const args = buildChromeLaunchArgs(profile.path, port, { ...options, profileRoot: this.root });
    const child = spawn(binary, args, { stdio: "ignore", detached: true });
    child.unref();
    if (child.pid) await markProfileUsed(profile.path, child.pid);
    return { child, pid: child.pid ?? 0, cdp_url: `http://127.0.0.1:${port}`, profile };
  }
}

/**
 * 同一个 profile 不许两个进程同时开（老项目 `ProfileLock`）。
 * Chrome 自己也会抢单实例锁，抢不到就静默把第二个进程变成"附着到已有实例"，
 * 结果 CDP 端口对不上、或者两个 driver 抢同一个 tab——报错位置离真相很远。
 *
 * 锁文件记的是 **Chrome 的 pid**（launcher 自己会退出，记它没用）。pid 不在了就当没有锁。
 */
function profileLockFile(profilePath: string): string {
  return join(profilePath, ".webpilot.lock");
}

export async function assertProfileFree(profilePath: string): Promise<void> {
  const file = profileLockFile(profilePath);
  let raw = "";
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return; // 没有锁文件
  }
  let pid = 0;
  try {
    pid = Number((JSON.parse(raw) as { pid?: number }).pid ?? 0);
  } catch {
    return; // 文件坏了，当没有锁（下面会被覆盖）
  }
  if (!Number.isInteger(pid) || pid <= 0) return;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (error) {
    alive = (error as NodeJS.ErrnoException).code === "EPERM";
  }
  if (alive) {
    throw new BrowserError(
      `profile 正在被 pid ${pid} 使用（同一个 profile 不能同时开两个 Chrome）：${profilePath}`,
    );
  }
}

export async function markProfileUsed(profilePath: string, pid: number): Promise<void> {
  await writeFile(profileLockFile(profilePath), JSON.stringify({ pid, at: new Date().toISOString() }, null, 2), "utf8");
}

export interface ChromeLaunchOptions {
  binary?: string;
  headless?: boolean;
  extraArgs?: string[];
  /** 独立缓存目录；不传就按 `resolveCacheDir` 自动选。 */
  cacheDir?: string;
  /** profiles 根目录（缓存回退目录要它）；不传取 profile 路径的上一级。 */
  profileRoot?: string;
  /**
   * 把窗口放到屏幕外（默认开）：之后 bringToFront 只切 tab，不抢用户焦点。
   * 必须在启动参数里给，运行期 setWindowBounds 会被窗口管理器夹回来（实测会变成最大化）。
   */
  offscreen?: boolean;
  /** 屏幕尺寸（算 offscreen 坐标用）；不传就现场探测。测试里传死值。 */
  screenSize?: { width: number; height: number };
}

/**
 * 屏幕尺寸（像素）。offscreen 的负坐标必须按屏幕算：写死 -2400 在 4K 屏（3840 宽）上
 * 窗口还在屏幕里，用户看得见它在动。顺序：环境变量 → xrandr → xdpyinfo → 1920x1080。
 */
export function screenSize(): { width: number; height: number } {
  const raw = (process.env.WEBPILOT_SCREEN_SIZE ?? "").trim();
  const fromEnv = /^(\d+)x(\d+)$/.exec(raw);
  if (fromEnv) return { width: Number(fromEnv[1]), height: Number(fromEnv[2]) };
  const run = (cmd: string, args: string[]): string => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return "";
    }
  };
  const xrandr = /current\s+(\d+)\s*x\s*(\d+)/.exec(run("xrandr", ["--current"]));
  if (xrandr) return { width: Number(xrandr[1]), height: Number(xrandr[2]) };
  const xdpyinfo = /dimensions:\s*(\d+)x(\d+)\s*pixels/.exec(run("xdpyinfo", []));
  if (xdpyinfo) return { width: Number(xdpyinfo[1]), height: Number(xdpyinfo[2]) };
  return { width: 1920, height: 1080 };
}

/** 屏幕外的坐标：往左/上挪出可视区，整窗都在屏幕外。 */
export function offscreenPosition(size: { width: number; height: number }): { x: number; y: number } {
  return { x: -(size.width + 400), y: -(size.height + 200) };
}

export interface ChromeLaunchResult {
  child: ChildProcess;
  pid: number;
  cdp_url: string;
  profile: ProfileInfo;
}

export function buildChromeLaunchArgs(profilePath: string, port: number, options: ChromeLaunchOptions = {}): string[] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BrowserError(`非法 CDP 端口: ${port}`);
  const cacheDir = options.cacheDir ?? resolveCacheDir(options.profileRoot ?? dirname(profilePath));
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profilePath}`,
    "--no-first-run",
    "--no-default-browser-check",
    // 老项目 BROWSER_ARGS 同款：让 Chrome 不给自己打自动化标记
    "--disable-blink-features=AutomationControlled",
    // 缓存物理隔离：没有这两行，profile 会被 Cache/Code Cache 吃到几百兆
    `--disk-cache-dir=${cacheDir}`,
    `--disk-cache-size=${DEFAULT_CACHE_SIZE_KB}`,
    // 窗口被挪出屏幕 / 最小化时 Chrome 会把页面判成「被遮挡」：定时器和渲染一起降频，
    // DOM 更新卡住，等待状态机的 MutationObserver 就永远等不到东西。
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ];
  if (options.headless) args.push("--headless=new");
  if (options.offscreen && !options.headless) {
    // 屏幕外：坐标给负值，窗口管理器不会夹回来（运行期 setWindowBounds 会）。
    // 尺寸照老项目（1280x720）；坐标按**真实屏幕**算——写死 -2400 在 4K 屏上还在屏幕里。
    const pos = offscreenPosition(options.screenSize ?? screenSize());
    args.push(`--window-position=${pos.x},${pos.y}`, "--window-size=1280,720");
  }
  args.push(...(options.extraArgs ?? []));
  return args;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += (await stat(full)).size;
  }
  return total;
}
