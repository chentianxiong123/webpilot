# Profile 管理（照搬老项目结论）

## 结论：缓存物理隔离，不删缓存

老项目把这条路走过一遍，结论写在 `AIweb2mcp/docs/profile-bloat.md`：**删缓存没用**。
删了浏览器一跑又写回来（刷盘），频繁删还有 profile 损坏风险。用户当年已经否决了"清缓存"方案。

真正的做法是**让缓存物理写不到登录态 profile**，用的是 Chrome 官方参数：

```
--disk-cache-dir=<独立目录>     # 同时重定向 HTTP Cache 和 Code Cache（Chromium 内部共用 backend）
--disk-cache-size=65536         # KB，64MB 上限，防独立目录自己无限长
```

老项目实测对照（加载 3 个真实大站）：

| | 不加参数 | 加了参数 |
|---|---|---|
| `Default/Cache` | 16M 写进 profile | **0** |
| `Default/Code Cache` | 480K 写进 profile | **0** |
| profile 总量 | 20M | **3.2M** |

登录态目录（`Cookies` / `Local Storage` / `IndexedDB` / `Sessions` / `Preferences`）**原样留在 profile**，
缓存隔离不碰它们。网站读不到启动参数（只有 `chrome://version` 可见），对反检测零影响。

## webpilot 的实现

`src/profiles.ts`：

| 东西 | 行为 |
|---|---|
| `resolveCacheDir(root)` | ① `WEBPILOT_CACHE_DIR` 强制覆盖 ② `/dev/shm/webpilot-cache`（tmpfs ≥1G 才用：写内存不写盘、重启自清） ③ 退回 `<profiles 根>/cache` |
| `buildChromeLaunchArgs()` | 启动参数里固定带 `--disk-cache-dir` + `--disk-cache-size=65536` |
| `ProfileManager.remove()` | **永远抛错**：用户登录态不可自动清理 |
| `ProfileManager.cacheDir()` | 这个 profiles 根目录对应的缓存目录（`profiles launch` 会打印出来） |

`--user-data-dir` 仍然只有一个：profile 就是登录态的唯一真相源，缓存由 Chrome 官方参数搬走。

## 禁止回归

- ❌ 不许引入"删 profile 缓存 / 清缓存"的模块（刷盘方案，用户否决过）
- ❌ 不许删掉 `--disk-cache-dir`（这是唯一能让缓存写不到 profile 的官方手段）
- ❌ 不许自动删 profile 目录（`remove()` 保持抛错）
- ❌ **不许复活"种子 + 工作副本 + symlink"那套**：老项目 2026-12-09 已彻底删除，
  相关存档文档和裸 profile 工具也已从仓库删掉。profile 只有**一个目录**，
  缓存靠 `--disk-cache-dir` 搬走，不做副本、不做软链、不枚举垃圾清单。
