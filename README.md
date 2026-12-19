# elyx-zh-cn

非官方、离线静态 AST 驱动的 **Elyx** 简体中文本地化工具与词典（当前支持 macOS Apple Silicon `Elyx 1.0.1` MVP）。

> **合规与免责声明**：本项目为独立社区开源工具，与 Elyx B.V. 无关联。仓库**仅包含自主编写的本地化引擎、术语表与纯中文语义词典**，不分发任何 Elyx 官方安装包、`app.asar`、商业字体、官方图标或源码片段；绝不触碰授权校验、Pro 计划限制或安全保护机制。

## 核心特性

- **离线静态 AST 精准替换**：只对白名单确认的 UI 节点做源码区间替换与语法复解析验证，不向 Elyx 注入常驻运行时脚本，也不开启调试端口。
- **保护边界清晰**：将 `glossary/protected.json` 作为受保护术语的唯一维护源，默认跳过 `code`/`pre`/`svg` 子树、自动 JSX `key`、CSS Module 哈希类名、快捷键、协议字段及第三方库，降低误翻用户内容与代码的风险。
- **原版只读与事务化副本交付**：MVP 仅支持 `--mode copy`（默认拒绝写入官方 `/Applications/Elyx.app` 或任意非受管已有目录）；流式重建 ASAR 时保留 `app.asar.unpacked` 外置原生库、Helper 及 `mosaic.node` 的官方原签，并逐文件校验重建后归档完整性。
- **事务化快照恢复**：对原版 `app.asar`、主可执行文件、`Info.plist` 与 `_CodeSignature` 全文件建立带 SHA-256 校验的快照；`restore` 先在独立暂存副本恢复并验签，再事务交换回受管副本。
- **跨版本增量维护**：通过 HTML 入口与 AST 模块图动态发现渲染分包（不绑定构建哈希文件名），支持 `extract` / `diff` 两遍精确比对。

## 图形界面（推荐普通用户）

```bash
npm install

# 方式 A：直接启动本地极简 Web GUI（macOS，自动在浏览器打开）
npm run gui

# 方式 B：一键编译原生 macOS 26+ (Apple Silicon arm64) SwiftUI Liquid Glass 桌面助手（需本机 Node.js 24+）
npm run build:mac-app
open "dist-app/Elyx 汉化助手.app"
```

## 命令行快速使用（macOS）

环境要求：Node.js 24+，本机已安装官方正版 `/Applications/Elyx.app`。

```bash
npm install
npm run build

# 1. 检查本机 Elyx 版本、官方签名与入口结构（只读）
node dist/src/cli/index.js inspect --app /Applications/Elyx.app

# 2. 全量扫描可译界面统计（写入仓库外 ~/Library/Application Support/ElyxZh/）
node dist/src/cli/index.js extract --app /Applications/Elyx.app

# 3. 校验词典、完整版本指纹与语法安全（只读）
node dist/src/cli/index.js verify --app /Applications/Elyx.app --locale zh-CN --profile macos-arm64-1.0.1

# 4. 只读预演（不建锁、不写磁盘）
node dist/src/cli/index.js apply --app /Applications/Elyx.app --mode copy --out ~/Applications/Elyx-zh.app --dry-run

# 5. 构建独立汉化副本（不修改官方 /Applications/Elyx.app）
node dist/src/cli/index.js apply \
  --app /Applications/Elyx.app \
  --mode copy \
  --out ~/Applications/Elyx-zh.app \
  --locale zh-CN \
  --profile macos-arm64-1.0.1

# 6. 从已验证快照恢复受管副本至官方原版
node dist/src/cli/index.js restore
```

## 关于 macOS 签名与更新

- 汉化副本仅重签外层应用包并严格校验保留了原始 entitlements；首次打开副本若触发登录态重置，重新登录一次即可（真实登录态下的钥匙串与全量画布体验仍待进一步实机验证）。
- 官方版本更新请始终通过未改动的原版 `/Applications/Elyx.app` 完成，更新后再运行 `extract` / `diff` / `apply`。

## 开发与测试

```bash
npm run typecheck
npm test
```
