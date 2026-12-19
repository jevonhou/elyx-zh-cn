# HANDOFF — elyx-zh-cn

## 当前进度（2026-12-19）

- **规范文档入口**：`AGENTS.md`（工作说明与门禁）、`PRODUCT.md`（轻量 PRD）、`ARCHITECTURE.md`（架构与数据边界）、`DESIGN.md`（Apple macOS 26/27 Liquid Glass 设计契约）、`.github/workflows/ci.yml`。
- **已完成 M1–M4 首个 MVP 闭环及桌面端交付**：
  - 核心引擎：纯内存领域层（`src/core/`）、Babel/parse5 AST 解析与共享候选构建器（`src/analysis/`）、Elyx 主进程 TS + 渲染层 AST 入口发现与收窄白名单适配器（`src/adapters/elyx/`）、全文件回读校验的流式 ASAR 重建器（`src/archive/`）、排他锁与统一事务提交/恢复协调器（`src/transaction/`）、macOS 平台路径准入/快照/签名校验模块（`src/platform/macos/`）、CLI 与用例编排（`src/application/`、`src/cli/`）。
  - 1.0.1 全量词典基线：**1,642 条 `approved` 语义词条**，**1,959 条规则**，精确命中 **2,331 处 UI 位置**（34 个文件），覆盖顶部菜单、标签栏、命令栏、属性检查器、应用设置、项目设置、Git/分享、引导向导与弹窗（含 React Compiler 受限安全绑定追踪；公开仓零官方英文原句、零官方二进制/源码）。
  - GUI 桌面助手：新增零依赖本地回环 HTTP/SSE 后端（`src/gui/`）、极简浏览器工作台（`src/gui/web/` + `elyx-zh gui`），以及 macOS 26+ (Apple Silicon) 原生 SwiftUI Liquid Glass 桌面端（`macos/Sources/` + `npm run build:mac-app` → `dist-app/Elyx 汉化助手.app`，通过 `--native` 私有 stdin 握手解耦网页资源，运行依赖本机 Node.js 24+）。
  - 验证范围：30 项单元/集成测试与 `craft-architecture` / `preflight-visual` / `preflight-fonts` / `craft-ux-motion` 扫描全部通过；`~/Applications/Elyx-zh.app` 与 `dist-app/Elyx 汉化助手.app` 均完成实屏验收；`/Applications/Elyx.app` 全程未改动；已支持轻量版与内置纯系统库 Node 24 独立版 Release 压缩包及 `SHA256SUMS.txt` 自动复验。

## 仍待下阶段迭代项

1. 在日常重度使用下持续打磨个别深层子弹窗或动态拼装提示。
2. 如需面向无 Node.js 用户发布免依赖 `.dmg`，可基于 Node SEA 将运行时打包进 `Elyx 汉化助手.app` 并实现 Windows/Linux `PlatformAdapter`。
3. 后续 Elyx 升级新版本时用 `extract` + `diff` 增量迁移词典与 Profile。
