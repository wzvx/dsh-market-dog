# Market Dog 兼容性检测与筛选 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让 Market Dog 知道每个目录插件对**当前 DSH 宿主版本**是否兼容：结果行直接标记「兼容 / 不兼容 / 未声明」，并在主面板筛选栏新增「兼容性」分组（全部 / 隐藏不兼容 / 只看兼容）。

**Architecture:** 照搬 dshmarket 已被验证的机制，落在 Market Dog 自己的三个半边里 —— ① 纯函数层 `lib/compat.js`（manifest 事实抽取 + 三态判定 + 客户端过滤器），② 有界按需索引 `lib/compat-store.js`（npm registry 逐版本 manifest 抓取 + 只缓存事实的磁盘缓存 + 熔断），③ 宿主版本解析 `lib/host-version.js`（分层解析，解析不到就全部 unknown）。搜索请求本身不等兼容性（延迟不变），面板拿到结果后再分批 POST 新路由 `/market-dog/api/compat`，徽标渐进补齐。

**Tech Stack:** 纯 Node ESM + 零运行时依赖（自己实现 semver range 比较）、`node --test`、宿主 `ctx.webServer` 路由、client.js React 桩工厂。

**Spec:** 本文件即规格；调研依据 = `dshmarket@1.86.1` 的 `lib/discovery-compatibility.js` / `lib/compatibility.js` / `lib/dsh-install.js`，以及宿主 gate 的 `dsh-app-boot/src/plugin-compatibility.ts`（本机实测宿主版本 `0.2.2-rc.5`，目录 15,188 条中 7,919 条有 `npm` 字段）。

## Global Constraints

- 零新增依赖：`package.json` `dependencies` 必须保持不存在/为空（publish-gate 会卡）。
- 所有新逻辑离线可测：`fetcher` / `now` / `readFile` / `env` 一律注入，测试不联网、不起真 HTTP。
- **未知绝不隐藏**：只有确认 `incompatible` 的行会被隐藏；`unknown`（未声明 / 无 npm 包 / 读不到 / 宿主版本未知）永远可见。
- 只缓存**事实**（version / enginesDsh / peers / deps），**结论绝不缓存**（结论依赖宿主版本）。
- 失败记录只进内存（单键 5 分钟、连续 8 次失败熔断 30 秒），不写盘。
- 判定规则与宿主 loader gate 一致：顶层 `engines.dsh` 单独定论；否则 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` lockstep 线的 peer + dependency 全部要满足；`cordis` / `schemastery` 一律忽略。
- 面板铁律（`dsh-panel-plugin-rules`）：client.js 顶层零声明；`ManifestIndex.dispose()` 挂 `ctx.effect`；`ctx.get` 读取包 try/catch。
- 版本三处同步：`package.json` 0.5.3 → **0.6.0**、`index.js` `VERSION`、`CHANGELOG.md`。
- 排序不动：兼容性不参与打分（score 公式与 deprecated 0.8 惩罚保持不变）。

## Review Focus

1. Desktop asar 布局下宿主版本解析不到 → 分组标题显示「宿主版本未知」，徽标全部消失，任何过滤模式都不隐藏行。
2. registry 不可达 / 被墙 → 行内显示「未检测」，列表长度不变，路由不返 500，盘上不留脏缓存。
3. 目录记录的 `version` 落后于 npm `latest` → 必须按目录那一版查 manifest；`version` 不是完整三段号时退回 `latest`。
4. `^0.0.1` 这类随手 caret 天花板 → 宿主更新不算不兼容；但宿主整条越过该线（`^0.1.x` vs 0.2 宿主）必须报不兼容，否则市场和安装闸门互相打脸。
5. 切换过滤模式时行不能凭空消失或复活：本页 verdict 未全部落地前不隐藏；AI 置顶的行同样受这个过滤器管。
6. manifest 字段畸形（`engines.dsh` 非字符串、range >256 字符）→ 该项 `unknown`，不抛错、不 500、不影响其它声明的确定结论。
7. 插件关→开：compat 索引与路由不得重复注册、不得残留泄漏。

任务分解与逐步验收见会话中批准的计划正文（Task 1 宿主版本解析 / Task 2 纯判定层 / Task 3 有界索引 / Task 4 compat 路由 / Task 5 面板 / Task 6 文档与版本），共 6 个任务、24 个步骤；总验收 6 条。
