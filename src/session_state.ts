/** 浏览器续接状态：每个平台独立 JSON，进程重启后可续。 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface SessionRecord {
  platform: string;
  cid: string;
  url: string;
  calls: number;
  updated_at: string;
}

export class SessionStateStore {
  private readonly file: string;
  readonly platform: string;

  constructor(stateDir: string, platform: string) {
    if (!platform) throw new Error("platform 不能为空");
    this.platform = platform;
    this.file = join(stateDir, "sessions", `${platform.replace(/[^a-zA-Z0-9_.-]/g, "_")}.json`);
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
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(full, null, 2), "utf8");
    return full;
  }
}
