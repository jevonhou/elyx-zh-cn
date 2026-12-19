# 架构与数据边界

## 结构与责任

| 模块 | 责任 | 维护路径 | 主要依赖 / 消费者 |
|---|---|---|---|
| 核心领域层 | 不可变契约、AST 区间规划、规则匹配、Profile 校验、词典加载 | `src/core/` | 纯内存零 I/O，被 `application` / `adapters` 复用 |
| AST 分析器 | Babel / parse5 解析与共享候选构建 | `src/analysis/` | 被 `src/adapters/elyx/` 消费 |
| Elyx 适配器 | 主进程 TS 与渲染层入口发现、受限绑定追踪与白名单分类 | `src/adapters/elyx/` | 依赖 `glossary/protected.json`、`src/analysis/` |
| ASAR 归档器 | 流式读取/重建 `app.asar`、保留 `unpacked` 与全文件回读校验 | `src/archive/` | 被 `application` 消费 |
| 事务协调器 | 排他锁、快照校验、暂存交换提交与中断恢复状态机 | `src/transaction/` | 读写 `~/Library/Application Support/ElyxZh/` |
| macOS 平台层 | 路径准入、官方/补丁签名校验、进程检测、快照/暂存复制 | `src/platform/macos/` | 被 `application` 消费 |
| 应用与 CLI | 用例编排、`inspect/extract/diff/verify/apply/restore/recover/gui` 入口 | `src/application/`、`src/cli/` | 驱动核心与 GUI 服务 |
| GUI 后端与网页 | 单一真相源 `GuiService`（`capabilities` + 排空停机）、回环 HTTP/SSE 服务与浏览器工作台 | `src/gui/`、`src/gui/web/` | 供浏览器模式与原生桌面端共同消费 |
| macOS 原生客户端 | 9 个 Swift 模块（DTO / Node 运行时定位 / 生命周期客户端 / 状态中心 / 只读更新检查 / 展示与动效 / 视图 / 设置 / AppKit 窗口） | `macos/Sources/` | 通过 `--native` 私有 `stdin` 握手调用 CLI 后端 |

## 数据与接口流向

```text
/Applications/Elyx.app (只读)
  → platform.inspect + signature check
  → adapters/elyx (AST 入口发现与白名单提取)
  → core/planning (词典 + Profile 严格区间规划)
  → archive/asar (暂存目录流式重建 + 全文件回读校验)
  → platform.finalizeSignature (ad-hoc 重签独立副本)
  → transaction/coordinator (原子交换至 ~/Applications/Elyx-zh.app)
```

- **数据隔离**：
  - 仓库内：`locales/zh-CN/`、`profiles/`、`glossary/protected.json`、`schemas/`（公开只读配置，受 AJV schema 校验）；
  - 仓外运行数据：`~/Library/Application Support/ElyxZh/`（锁文件、原版快照、受管状态 `managed.json`、事务日志、提取报告）；
  - 构建产物：`dist/`、`dist-app/`、`dist-release/`（均在 `.gitignore`）。
- **GUI 通信与认证契约**：
  - 仅监听 `127.0.0.1` 动态端口，校验 `Host` 与 `Origin`，限制 JSON 请求体 `<= 16 KB`；
  - 浏览器模式：由 `GET /` 注入 64 字符（256 bit）随机 `sessionToken`，启用 `X-Frame-Options: DENY` 与严格 CSP；
  - 原生模式（`--native`）：父进程用 `SecRandomCopyBytes` 生成 64 字符（256 bit）token 经私有 `stdin` 管道发送，后端关闭静态网页路由（`serveWebAssets: false`）并仅通过 `stdout` 输出 `ELYX_ZH_NATIVE_READY={"url","port"}`（绝不输出 token）。

## 边界与恢复

- **代码回滚 vs 数据恢复**：Git 回滚只影响工具自身源码；目标副本恢复依赖仓外 `~/Library/Application Support/ElyxZh/snapshots/` 中带 SHA-256 校验的官方原版快照。
- **优雅停机与事务安全**：
  - `GuiService.beginShutdown()` 置位排空状态，后续写任务返回 `503`，等待当前 `activeJobPromise` 自然完成后关闭服务；
  - CLI 对 `SIGINT` / `SIGTERM` 保持持久化幂等监听，避免排空期间重复信号强杀事务；
  - 原生窗口点红灯/`⌘W` 仅隐藏留驻 Dock（`orderOut`，点击 Dock 或 `⌘0` 秒回，不中断后台事务）；`⌘Q` / Dock 退出通过 `applicationShouldTerminate(.terminateLater)` 在事务执行期间拉回窗口协商等待排空，全程异步非阻塞。

## 可执行边界与结构维护

| 职责/模块 | 允许依赖 | 禁止方向 | 检查入口 |
|---|---|---|---|
| `src/core/*` | 仅同层与标准库 | 禁止依赖 `platform` / `gui` / `cli` | `npm run typecheck` + `scan-entropy.mjs` |
| `macos/Sources/*` | 本地回环 `/api/*`、原生 AppKit/SwiftUI，以及仅限 `UpdateChecker.swift` 的只读公开 `GET https://api.github.com/repos/jevonhou/elyx-zh-cn/releases/latest` | 禁止解析 HTML 模板或链接 `WebKit`；禁止其他模块发起外部网络请求、上报遥测或自动下载执行远端产物 | `scripts/build-macos-gui-app.sh` + `gui-server.test.ts` |
| `src/gui/web/*` | 仅消费 `/api/*` 与 `capabilities` | 禁止保留已废弃的 `WKWebView` 消息桥 | `scan-visual.mjs` + `scan-ux-motion.mjs` |
| 公开仓库 | 仅纯中文词典、SHA-256 指纹与自研代码 | 禁止写入官方英文原句、官方二进制或商标图标 | 词典 schema 测试（`npm test`） |

- **复杂度监控**：单文件 400–500 行为复核信号，800 行为硬上限；增量检查命令见 `AGENTS.md`。
