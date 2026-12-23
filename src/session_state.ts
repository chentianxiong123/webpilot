/** 浏览器续接状态：每个平台独立 JSON，进程重启后可续。 */
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { FileMutex, atomicWriteFile } from "./file_lock.ts";

export interface SessionRecord {
  platform: string;
  cid: string;
  url: string;
  calls: number;
  updated_at: string;
}

export class SessionStateStore {
  private readonly file: string;
  private readonly fileLock: FileMutex;
  readonly platform: string;

  constructor(stateDir: string, platform: string) {
    if (!platform) throw new Error("platform 不能为空");
    this.platform = platform;
    this.file = join(stateDir, "sessions", `${platform.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
    this.fileLock = new FileMutex(`${this.file}.lock`);
  }

  async load(): Promise<SessionRecord | null> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as SessionRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async save(record: Omit<SessionRecord, "platform" | "updated_at">): Promise<SessionRecord> {
    if (!record.cid) throw new Error("续接状态 cid 为空，拒绝保存");
    const full: SessionRecord = {
      ...record,
      platform: this.platform,
      updated_at: new Date().toISOString(),
    };
    await this.fileLock.run(() => atomicWriteFile(this.file, JSON.stringify(full, null, 2)));
    return full;
  }

  /** 会话确实没了（用户清空历史/服务端删除）时清掉失效记录，别让它一直拖着旧 cid。 */
  async clear(): Promise<void> {
    await this.fileLock.run(async () => {
      await unlink(this.file).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    });
  }
}
