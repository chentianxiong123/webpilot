/** Chrome profile 管理：只做列出/创建/检查，绝不删除用户数据。 */
import { mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BrowserError } from "./errors.ts";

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
