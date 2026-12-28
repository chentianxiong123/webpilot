import assert from "node:assert/strict";
import test from "node:test";
import { loadPlatformConfigFile, DEGRADED_PLATFORMS, isDegradedPlatform } from "../src/config.ts";

test("降级平台列表：newapi 游乐场 / 商汤 / 秘塔，单纯分类标记", async () => {
  assert.deepEqual([...DEGRADED_PLATFORMS], ["newapi/agnes", "sensetime/SenseNova-V6.5-Pro", "metaso"]);
  assert.equal(isDegradedPlatform("newapi/agnes"), true);
  assert.equal(isDegradedPlatform("sensetime/SenseNova-V6.5-Pro"), true);
  assert.equal(isDegradedPlatform("metaso"), true);
  assert.equal(isDegradedPlatform("doubao"), false);
  for (const file of ["platform.newapi.json", "platform.sensetime.json", "platforms/metaso.json"]) {
    const cfg = await loadPlatformConfigFile(file);
    assert.equal(cfg.degraded, true, `${file} 要标 degraded`);
    assert.ok(DEGRADED_PLATFORMS.includes(cfg.key), `${file} 的 key 要在列表里`);
  }
});

test("启动开关：只有 enabled === true 的平台才启动/暴露（照老项目）", async () => {
  const { enabledPlatforms } = await import("../src/config.ts");
  const wenxin = await loadPlatformConfigFile("platform.wenxin.json");
  const newapi = await loadPlatformConfigFile("platform.newapi.json");
  const sensetime = await loadPlatformConfigFile("platform.sensetime.json");
  assert.equal(wenxin.enabled, true);
  assert.equal(newapi.enabled, false);
  assert.equal(sensetime.enabled, false);
  assert.deepEqual(enabledPlatforms([wenxin, newapi, sensetime]).map((p) => p.key), ["wenxin/ernie"]);
});
