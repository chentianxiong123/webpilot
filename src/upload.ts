/**
 * 附件上传（文档 + 图片）：纯校验与 payload 构造，不碰浏览器。
 *
 * 照搬老项目 `core/upload_policy.py` 的抽象：平台性质结构化进配置
 * （`upload.doc_accept` / `upload.image_accept` / `upload.mixed_allowed` /
 * `upload.image_box_index`），这里是**唯一拦截口**——错的上传组合在开浏览器之前就被拒，
 * 不用等平台前端把它吞掉。
 *
 * 两条路：
 * - **文档**（`file` 单文件 / `files` 多文件）：后缀必须 ∈ `doc_accept`；
 *   源码直传会改名成 `.txt`，所以只要求平台文档口含 `.txt`。
 * - **图片**（`images`）：后缀必须 ∈ `image_accept`，**原名直传、不改名**。
 * - 混发：文档与图片同轮 → 按 `mixed_allowed` 判定（缺省禁止，商汤实测串味）。
 */
import { basename } from "node:path";
import { UploadError } from "./errors.ts";

export interface UploadPayload {
  name: string;
  buffer: Buffer;
  mimeType?: string;
}

export interface UploadLimits {
  /** 文档口收的后缀（小写，带点）。空 = 该平台没有文档口。 */
  docAccept: string[];
  /** 图片口收的后缀（小写，带点）。空 = 图片上传被禁用。 */
  imageAccept: string[];
  /** 文档与图片能不能同轮混发。缺省 false。 */
  mixedAllowed: boolean;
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

/**
 * 校验本轮上传组合是否符合平台性质。合法返回 `""`，非法返回中文说明。
 *
 * - `file`：本地单文件路径，只看后缀。
 * - `files`：`{name}` 列表，文档口直传（源码会被改名成 .txt）→ 判据 = 文档口含 .txt，
 *   且每个原名不得是图片后缀（图片藏在 files 里 = 错路，应走 images）。
 * - `images`：`{name}` 列表，原名直传，逐个判图片白名单。
 */
export function validateUploads(
  platform: string,
  limits: UploadLimits,
  input: { file?: string; files?: Array<{ name: string }>; images?: Array<{ name: string }> } = {},
): string {
  const docAccept = limits.docAccept.map((item) => item.toLowerCase());
  const imgAccept = limits.imageAccept.map((item) => item.toLowerCase());
  const hasDoc = Boolean(input.file) || (input.files?.length ?? 0) > 0;
  const hasImg = (input.images?.length ?? 0) > 0;

  if (hasDoc && hasImg && !limits.mixedAllowed) {
    return (
      `平台 ${platform} 不支持文档与图片同轮混发（upload.mixed_allowed=false）。`
      + "请只传文档（files）或只传图片（images），不要同轮混用。"
    );
  }

  if (input.file) {
    const suf = suffix(input.file);
    if (imgAccept.includes(suf) && !docAccept.includes(suf)) {
      return `平台 ${platform} 是图片后缀 ${suf}，但 file 走文档口。图片请用 images 参数（原名直传到图片口），不要用 file。`;
    }
    if (!docAccept.includes(suf)) {
      const acc = [...docAccept].sort().join("、") || "（无文档口）";
      return `平台 ${platform} 文档口不收 ${suf || "(无后缀)"} 文件（accept：${acc}）。源码请改用 files 参数（服务端改名 .txt 直传）；图片请用 images。`;
    }
  }

  if (input.files?.length) {
    if (!docAccept.includes(".txt")) {
      const acc = [...docAccept].sort().join("、") || "（无文档口）";
      return `平台 ${platform} 不支持文档直传（accept：${acc}）。该平台请把内容塞进 prompt，或换文档口平台。`;
    }
    const badImg = input.files.map((item) => item.name).filter((name) => imgAccept.includes(suffix(name)));
    if (badImg.length > 0) {
      return `files 里混进了图片 ${JSON.stringify(badImg)}：图片请走 images 参数（原名直传到图片口），不要改名成 .txt 塞进文档口。`;
    }
  }

  if (input.images?.length) {
    if (imgAccept.length === 0) {
      return `平台 ${platform} 图片上传已禁用（upload.image_accept 为空），不支持传图片。`;
    }
    const bad = input.images.map((item) => item.name).filter((name) => !imgAccept.includes(suffix(name)));
    if (bad.length > 0) {
      const acc = [...imgAccept].sort().join("、");
      return `平台 ${platform} 图片口不收 ${JSON.stringify(bad)}（accept：${acc}）。文档请用 files 参数。`;
    }
  }
  return "";
}

/** 校验不通过就明确抛 `UploadError`（不静默跳过、不改走别的口）。 */
export function assertUploads(
  platform: string,
  limits: UploadLimits,
  input: { file?: string; files?: Array<{ name: string }>; images?: Array<{ name: string }> },
): void {
  const why = validateUploads(platform, limits, input);
  if (why !== "") throw new UploadError(why);
}

/** 按后缀给图片 mime；不认识的后缀当 `image/png`（老项目同款）。 */
export function imageMime(name: string): string {
  return IMAGE_MIME[suffix(name)] ?? "image/png";
}

/**
 * `[{name, b64}]` → `UploadPayload[]`（**原名直传、不改名**）。
 * base64 解码失败 / 文件名为空 → 明确抛 `UploadError`，不静默跳过。
 * 名字带路径时只取 basename（平台只看到文件名）。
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
