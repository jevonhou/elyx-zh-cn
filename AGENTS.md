# 项目工作说明（elyx-zh-cn）

## 项目与入口

- **用途、平台与技术栈**：非官方、离线静态 AST 驱动的 Elyx 简体中文汉化引擎、词典、CLI、Web 工作台及 macOS 26+ (Apple Silicon) 原生 SwiftUI Liquid Glass 桌面助手（TypeScript / Node.js 24+ / Swift 6）。
- **产品需求**：`PRODUCT.md`
- **设计权威**：`DESIGN.md`（代码维护源：`macos/Sources/` 与 `src/gui/web/app.css`）
- **架构边界**：`ARCHITECTURE.md`
- **当前状态**：`HANDOFF.md`

## 目录与运行

| 内容 | 路径/命令 | 核实状态 |
|---|---|---|
| 核心源码与测试 | `src/`、`macos/Sources/`、`tests/` | 已核实 |
| 词典与指纹 | `locales/zh-CN/`、`profiles/`、`glossary/protected.json` | 已核实 |
| 运行环境 | macOS 26+ (Apple Silicon `arm64`)、Node.js 24+、Xcode Swift SDK 26+ | 已核实 |
| 安装依赖 | `npm install` | 已执行 |
| 类型检查与测试 | `npm run typecheck && npm test`（30 项单元+集成测试） | 已执行 |
| Web GUI 启动 | `npm run gui` | 已执行 |
| 原生桌面端打包 | `npm run build:mac-app` → `dist-app/Elyx 汉化助手.app` | 已执行 |
| 开源发布包打包 | `npm run package:release` / `bash scripts/package-release.sh --standalone` → `dist-release/` | 已执行 |

## 项目红线与约束

1. **版权与合规红线**：公开仓仅包含自研引擎、术语表与纯中文词典（SHA-256 指纹 + 中文译文），**严禁**提交任何 Elyx 官方安装包、`app.asar`、商业字体、官方图标、原始英文句子或绕过授权/签名机制的代码。
2. **官方原版只读保护**：禁止写入或修改 `/Applications/Elyx.app`，MVP 与桌面端仅允许 `--mode copy` 交付独立中文副本并拒绝覆盖任意非受管已有路径。
3. **单一真相源**：
   - 受保护术语：`glossary/protected.json`；
   - GUI 操作能力与冲突状态：`src/gui/service.ts`（`capabilities`），原生端与 Web 端统一消费；
   - 原生桌面启动经 `--native` 私有 `stdin` JSON 握手，禁止耦合网页 HTML 模板。
4. **运行态数据隔离**：所有提取产物、快照与事务状态写入仓外 `~/Library/Application Support/ElyxZh/`；`dist/`、`dist-app/`、`dist-release/` 保持 `.gitignore` 忽略。
5. **Apple Liquid Glass 边界**：原生 UI 严格遵循 `DESIGN.md`（纯净实底内容层 + 仅顶部导航与主页主操作使用原生 Liquid Glass，禁止全屏毛玻璃与玻璃叠玻璃）。

## 规则与检查入口

| 规则类别 | 适用范围 | 真实检查入口 | 执行时机 | 状态 |
|---|---|---|---|---|
| 类型与功能回归 | `src/`、`tests/`、`locales/`、`profiles/` | `npm run typecheck && npm test` | 修改时 / CI | 已接线（本地 + CI） |
| 架构熵与大文件门禁 | 全仓源码与样式 | `scan-entropy.mjs . --fail-on-threshold --large-file-lines 800 --max-style-lines 800` | 里程碑收口 | 本地已核实 |
| 视觉与动效卫生 | `src/gui/web/` | `scan-visual.mjs` + `scan-ux-motion.mjs` | UI 修改时 | 本地已核实（0 findings） |
| 商用字体合规 | 全仓含构建产物 | `scan-fonts.mjs . --include-build --strict` | 发布前 | 本地已核实（0 findings） |
| 原生编译与实屏 | `macos/Sources/` | `npm run build:mac-app` + 实机浅/深色验收 | 原生改动时 | 本地已核实 |
| 官方原版完整性 | `/Applications/Elyx.app` | `codesign --verify --deep --strict /Applications/Elyx.app` | 交付前 | 本地已核实 |

> 规则/命令变化同步更新本文件；视觉变化更新 `DESIGN.md`；提交与发布始终以用户当轮明确授权为准。
