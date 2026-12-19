# elyx-zh-cn

非官方、离线静态 AST 驱动的 **Elyx** 简体中文汉化助手与语义词典（当前支持 macOS Apple Silicon `Elyx 1.0.1`，已覆盖 **1,642 条语义 / 2,331 处界面**）。

<p align="center">
  <img src="docs/images/helper-home-light.png" alt="Elyx 汉化助手主页" width="360" />
  <img src="docs/images/helper-settings-light.png" alt="Elyx 汉化助手设置页" width="360" />
</p>

> **合规与免责声明**：本项目为独立社区开源工具（GPL-3.0 开源协议），与 Elyx B.V. 无关联。仓库**仅包含自主编写的本地化引擎、术语表、原创桌面助手与纯中文语义词典**，不分发任何 Elyx 官方安装包、`app.asar`、商业字体、官方图标或官方源码片段；绝不触碰授权校验、Pro 计划限制或任何安全保护机制。

---

## 核心特性

- **官方原版全程只读**：仅在独立副本（默认 `~/Applications/Elyx-zh.app`）中完成汉化，绝不写入或修改 `/Applications/Elyx.app`，随时可从原版运行官方自动更新。
- **离线静态 AST 精准替换**：只对白名单确认的 UI 文本节点做源码区间替换与复解析验证，不注入常驻运行时脚本、不开启远程调试端口，零运行时性能损耗。
- **设计师母语级词典与术语保护**：统一以 `glossary/protected.json` 与 `glossary/design.json` 为准，保留 `Agent` / `Token` / `Jet` 等核心专业词，跳过代码、快捷键、协议字段与用户输入，避免误翻设计稿内容。
- **事务化 SHA-256 快照恢复**：汉化前对原版核心文件建立带 SHA-256 校验的本地快照，支持随时一键原子还原为官方英文原版。
- **原生 macOS 26+ Liquid Glass 桌面助手 + Web 工作台 + CLI**：一套本地化引擎同时驱动原生 SwiftUI 桌面助手、本地浏览器工作台与命令行工具；原生助手支持轻量只读检查 GitHub Releases 新版本（零遥测，汉化/校验/还原全程 100% 本地离线）。

---

## 快速开始（设计师推荐 · 零命令行）

### 环境要求
- macOS 26+（Apple Silicon `arm64`）
- 本机已安装官方正版 `/Applications/Elyx.app`（当前适配 `1.0.1`）
- 若下载轻量版成品包，需本机已安装 Node.js 24+；若下载 `standalone` 独立版，则**无需额外安装 Node.js**

### 使用步骤
1. 前往本项目的 **Releases** 页面下载最新的 `Elyx-zh-cn-Helper-v0.1.0-macos-arm64-standalone.zip`（独立版，内置 Apple Silicon Node.js 24 运行时与完整开源许可）或轻量版 `.zip`，解压后将 **`Elyx 汉化助手.app`** 拖入「应用程序」文件夹。
2. **首次打开未公证应用（macOS 26）**：由于社区开源版本采用本地 ad-hoc 签名，首次双击会触发系统拦截提示；请点击「完成」关闭弹窗，然后打开 **系统设置 → 隐私与安全性**，在页面底部「安全性」区域点击 **「仍要打开」** 并验证本机密码即可。习惯终端的用户也可在拖入「应用程序」后执行一行命令解除隔离，再双击打开：
   ```bash
   xattr -dr com.apple.quarantine "/Applications/Elyx 汉化助手.app"
   ```
3. 打开后点击蓝色主按钮 **「生成中文版」**，约数秒即可在 `~/Applications/Elyx-zh.app` 生成独立简体中文副本；完成后点击 **「打开中文版」** 即可使用。
4. 随时可点击主页底部的 **「还原为英文」**，基于本地校验快照将副本恢复为完整官方签名原版。

---

## 开发者与源码构建

环境要求：macOS 26+（Apple Silicon `arm64`）、Node.js 24+、Xcode Command Line Tools（仅编译原生 SwiftUI 桌面壳时需要；普通用户运行已打包好的助手无需安装开发工具）。

```bash
# 克隆本仓库后进入项目根目录
npm install

# 方式 A：启动本地极简 Web 工作台（自动在浏览器打开）
npm run gui

# 方式 B：一键编译原生 macOS 26+ SwiftUI Liquid Glass 桌面助手
npm run build:mac-app
open "dist-app/Elyx 汉化助手.app"

# 方式 C：构建可分发的 Release 压缩包与 SHA256SUMS.txt（输出到 dist-release/）
npm run package:release                       # 轻量版（需目标机器有 Node.js 24+）
bash scripts/package-release.sh --standalone  # 独立版（仅接受纯系统库官方 arm64 Node 24，附完整 LICENSE）
```

---

## 命令行快速使用（CLI）

```bash
npm run build

# 1. 只读检查本机 Elyx 版本、官方签名与入口结构
node dist/src/cli/index.js inspect --app /Applications/Elyx.app

# 2. 全量扫描可译界面（报告写入仓外 ~/Library/Application Support/ElyxZh/）
node dist/src/cli/index.js extract --app /Applications/Elyx.app

# 3. 只读校验词典、完整版本指纹与 AST 语法安全
node dist/src/cli/index.js verify --app /Applications/Elyx.app --locale zh-CN --profile macos-arm64-1.0.1

# 4. 只读预演（不建锁、不写磁盘）
node dist/src/cli/index.js apply --app /Applications/Elyx.app --mode copy --out ~/Applications/Elyx-zh.app --dry-run

# 5. 生成独立简体中文副本（不修改官方 /Applications/Elyx.app）
node dist/src/cli/index.js apply \
  --app /Applications/Elyx.app \
  --mode copy \
  --out ~/Applications/Elyx-zh.app \
  --locale zh-CN \
  --profile macos-arm64-1.0.1

# 6. 从已验证快照还原受管副本至官方原版
node dist/src/cli/index.js restore
```

---

## 常见问题（FAQ）

**1. 会影响官方原版 Elyx 或官方自动更新吗？**

不会。`/Applications/Elyx.app` 全程保持只读原签。当 Elyx 发布新版本时，直接打开官方原版更新即可；等本仓库发布对应新版本的汉化助手后，下载新版助手并在设置页点击「重新汉化」即可同步更新中文副本。

**2. 打开中文版时提示「官方英文原版正在运行」？**

中文副本与官方原版共享同一应用 Bundle ID 单实例锁，无法同时打开两个进程。点击助手顶部的「退出原版」即可无缝切换。

**3. 首次打开中文副本需要重新登录吗？**

汉化副本仅重签外层应用包并严格保留原始 entitlements，首次启动如触发 macOS 钥匙串授权或登录态刷新，按正常流程登录一次即可。

**4. 发现某处翻译别扭、直译或按钮文字被截断？**

非常欢迎直接提交「译文纠错 / 润色」Issue 或修改 `locales/zh-CN/*.json` 提交 PR！详见 [CONTRIBUTING.md](CONTRIBUTING.md)。

---

## 开发、测试与项目文档

```bash
npm run typecheck
npm test
```

- 贡献与词典润色指南：[CONTRIBUTING.md](CONTRIBUTING.md)
- 产品规格与验收边界：[PRODUCT.md](PRODUCT.md)
- 架构与数据隔离说明：[ARCHITECTURE.md](ARCHITECTURE.md)
- macOS 26+ Liquid Glass 设计契约：[DESIGN.md](DESIGN.md)
- 许可证：[GNU GPL v3.0](LICENSE)
