# HANDOFF — elyx-zh-cn

## 当前进度（2026-12-19）

- **已完成 M1–M4 首个 MVP 闭环及首轮审查加固**：
  - 核心引擎：纯内存领域层（`src/core/`）、Babel/parse5 AST 解析与共享候选构建器（`src/analysis/`）、Elyx 主进程 TS + 渲染层 AST 入口发现与收窄白名单适配器（`src/adapters/elyx/`）、全文件回读校验的流式 ASAR 重建器（`src/archive/`）、排他锁与统一事务提交/恢复协调器（`src/transaction/`）、macOS 平台路径准入/快照/签名校验模块（`src/platform/macos/`）、CLI 与用例编排（`src/application/`、`src/cli/`）。
  - 1.0.1 全量词典基线：**1,642 条 `approved` 语义词条**，**1,959 条规则**，精确命中 **2,331 处 UI 位置**（34 个文件），覆盖顶部菜单、标签栏、命令栏、属性检查器、应用设置、项目设置、Git/分享、引导向导与弹窗（含 React Compiler 受限安全绑定追踪；公开仓零官方英文原句、零官方二进制/源码）。
  - 验证范围：18 项单元/集成测试与 `craft-architecture` 熵扫描全部通过；`~/Applications/Elyx-zh.app` 已完成实屏巡检（项目设置、应用设置、主画布+图层栏+右侧属性检查器、`⌘K` 命令栏），确认排版清晰零截断；`/Applications/Elyx.app` 全程未改动。

## 仍待下阶段迭代项

1. 在日常重度使用下持续打磨个别深层子弹窗或动态拼装提示。
2. 为非技术用户封装极简图形界面（复用 `src/application/`）并实现 Windows/Linux `PlatformAdapter`。
3. 后续 Elyx 升级新版本时用 `extract` + `diff` 增量迁移词典与 Profile。
