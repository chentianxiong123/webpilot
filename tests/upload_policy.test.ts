import assert from "node:assert/strict";
import test from "node:test";
import {
  assertImages,
  imagePayloads,
  imageUrlToPayload,
  validateImages,
  type UploadLimits,
} from "../src/upload.ts";
import { UploadError } from "../src/errors.ts";
import { imagesFromMessages } from "../src/server.ts";

const limits: UploadLimits = { imageAccept: [".png", ".jpg", ".jpeg"] };

test("upload 策略：图片后缀白名单 / 图片口被禁用", () => {
  assert.equal(validateImages("p", limits, [{ name: "x.png" }]), "");
  assert.match(validateImages("p", limits, [{ name: "x.webp" }]), /图片口不收/);
  assert.match(
    validateImages("p", { imageAccept: [] }, [{ name: "x.png" }]),
    /图片上传已禁用/,
  );
});

test("upload 策略：不合法就抛 UploadError（不静默跳过）", () => {
  assert.throws(
    () => assertImages("p", limits, [{ name: "x.webp" }]),
    (error: unknown) => error instanceof UploadError && /图片口不收/.test(error.message),
  );
});

test("imagePayloads：base64 解码 + 原名直传 + 按后缀给 mime", () => {
  const b64 = Buffer.from("hello").toString("base64");
  const [one] = imagePayloads([{ name: "/a/b/图.PNG", b64 }]);
  assert.equal(one!.name, "图.PNG", "带路径只取 basename，名字不改");
  assert.equal(one!.mimeType, "image/png");
  assert.equal(one!.buffer.toString(), "hello");
  assert.equal(imagePayloads([{ name: "x.webp", b64 }])[0]!.mimeType, "image/webp");
  // 文件名为空 / 内容为空 → 明确报错
  assert.throws(() => imagePayloads([{ name: "", b64 }]), UploadError);
  assert.throws(() => imagePayloads([{ name: "x.png", b64: "" }]), /内容为空/);
});

test("imageUrlToPayload：data URI → {name, b64}；远程 URL 明确拒绝", () => {
  const b64 = Buffer.from("png-bytes").toString("base64");
  const payload = imageUrlToPayload(`data:image/jpeg;base64,${b64}`, 1);
  assert.equal(payload.name, "image-2.jpg");
  assert.equal(payload.b64, b64);
  assert.throws(() => imageUrlToPayload("https://example.com/a.png"), /只支持 data:image/);
  assert.throws(() => imageUrlToPayload("data:text/plain;base64,aGk="), /只支持 data:image/);
});

test("imagesFromMessages：只取最后一条带图的 user 消息", () => {
  const b64 = Buffer.from("img").toString("base64");
  const messages = [
    { role: "user", content: [{ type: "text", text: "旧图" }, { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } }] },
    { role: "assistant", content: "收到" },
    { role: "user", content: [{ type: "text", text: "新图" }, { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } }] },
  ] as never;
  const images = imagesFromMessages(messages);
  assert.equal(images.length, 1);
  assert.equal(images[0]!.name, "image-1.png");
  assert.equal(images[0]!.buffer.toString(), "img");
  // 纯文本请求没有图
  assert.deepEqual(imagesFromMessages([{ role: "user", content: "你好" }] as never), []);
});
