# HANDOFF — elyx-zh-cn

## 当前进度（2026-12-19）

- **已完成 M1–M4 首个 MVP 闭环及首轮审查加固**：
  - 核心引擎：纯内存领域层（`src/core/`）、Babel/parse5 AST 解析与共享候选构建器（`src/analysis/`）、Elyx 主进程 TS + 渲染层 AST 入口发现与收窄白名单适配器（`src/adapters/elyx/`）、全文件回读校验的流式 ASAR 重建器（`src/archive/`）、排他锁与统一事务提交/恢复协调器（`src/transaction/`）、macOS 平台路径准入/快照/签名校验模块（`src/platform/macos/`）、CLI 与用例编排（`src/application/`、`src/cli/`）。
  - 1.0.1 词典基线：**304 条 `approved` 语义词条**，规则预期精确命中 **580 处 UI 位置**，覆盖 7 个词典领域（公开仓零官方英文原句、零官方二进制/源码）。
  - 验证范围：合成单元与端到端集成测试全部通过；隔离副本上已实测 `apply` 启动拉起全套进程与 `restore` 通过 `spctl --assess`（`Notarized Developer ID`）。

## 仍待实机/下阶段验证项

1. 在真实登录态下实机验收 `mosaic.node` 画布编辑、`native-keymap` 快捷键、中文排版防截断以及首次重签后的钥匙串授权体验。
2. 按需补齐剩余 ~1,300 条次高频词条。
3. 为非技术用户封装极简图形界面（复用 `src/application/`）并实现 Windows/Linux `PlatformAdapter`。
