/**
 * 图片上传校验与 payload 构造，不碰浏览器。
 *
 * 平台性质结构化进配置（`upload.image_accept`），这里是**唯一拦截口**——
 * 错的上传在开浏览器之前就被拒，不用等平台前端把它吞掉。
 */
import { basename } from "node:path";
import { UploadError } from "./errors.ts";

export interface UploadPayload {
  name: string;
  buffer: Buffer;
  mimeType?: string;
}

export interface UploadLimits {
  /** 图片口收的后缀（小写，带点）。空 = 图片上传被禁用。 */
  imageAccept: string[];
}

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
};

function suffix(name: string): string {
  const match = /\.[A-Za-z0-9]+$/.exec(name);
  return match ? match[0].toLowerCase() : "";
}

/** 校验图片后缀是否符合平台性质。合法返回 `""`，非法返回中文说明。 */
export function validateImages(
  platform: string,
  limits: UploadLimits,
  images: Array<{ name: string }>,
): string {
  if (images.length === 0) return "";
  const imgAccept = limits.imageAccept.map((item) => item.toLowerCase());
  if (imgAccept.length === 0) {
    return `平台 ${platform} 图片上传已禁用（upload.image_accept 为空），不支持传图片。`;
  }
  const bad = images.map((item) => item.name).filter((name) => !imgAccept.includes(suffix(name)));
  if (bad.length > 0) {
    const acc = [...imgAccept].sort().join("、");
    return `平台 ${platform} 图片口不收 ${JSON.stringify(bad)}（accept：${acc}）。`;
  }
  return "";
}

/** 校验不通过就明确抛 `UploadError`（不静默跳过）。 */
export function assertImages(
  platform: string,
  limits: UploadLimits,
  images: Array<{ name: string }>,
): void {
  const why = validateImages(platform, limits, images);
  if (why !== "") throw new UploadError(why);
}

/** 按后缀给图片 mime；不认识的后缀当 `image/png`（老项目同款）。 */
export function imageMime(name: string): string {
  return IMAGE_MIME[suffix(name)] ?? "image/png";
}

/**
 * `[{name, b64}]` → `UploadPayload[]`（**原名直传、不改名**）。
 * base64 解码失败 / 文件名为空 → 明确抛 `UploadError`，不静默跳过。
 */
export function imagePayloads(images: Array<{ name: string; b64: string }>): UploadPayload[] {
  const out: UploadPayload[] = [];
  for (const item of images) {
    const name = basename(String(item.name ?? "").replace(/\\/g, "/"));
    if (name === "") throw new UploadError("images 里有文件缺少 name（文件名不能为空）");
    let buffer: Buffer;
    try {
      buffer = Buffer.from(String(item.b64 ?? ""), "base64");
    } catch (error) {
      throw new UploadError(`图片 ${JSON.stringify(name)} base64 解码失败: ${(error as Error).message}`);
    }
    if (buffer.length === 0) throw new UploadError(`图片 ${JSON.stringify(name)} 内容为空（base64 解码出 0 字节）`);
    out.push({ name, buffer, mimeType: imageMime(name) });
  }
  return out;
}

/** OpenAI `image_url` part 的 data URI → `{name, b64}`。不是 data URI 就明确报错。 */
export function imageUrlToPayload(url: string, index = 0): { name: string; b64: string } {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url.trim());
  if (!match) {
    throw new UploadError(
      `只支持 data:image/...;base64 的图片（第 ${index + 1} 张不是）。远程 URL 请先下载成本地字节。`,
    );
  }
  const mime = match[1]!.toLowerCase();
  if (!mime.startsWith("image/")) {
    throw new UploadError(`只支持 data:image/...;base64 的图片（第 ${index + 1} 张是 ${mime}）。远程 URL 请先下载成本地字节。`);
  }
  const ext = Object.entries(IMAGE_MIME).find(([, value]) => value === mime)?.[0] ?? ".png";
  return { name: `image-${index + 1}${ext}`, b64: match[2]!.replace(/\s+/g, "") };
}
