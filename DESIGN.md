---
version: alpha
name: "Elyx 汉化助手"
description: "macOS 26+ 原生 SwiftUI Liquid Glass 桌面助手与浏览器工作台设计规范（代码优先维护）。"
colors:
  canvas-light: "#f6f7f9"
  surface-light: "#ffffff"
  ink-light: "#16181d"
  muted-light: "#585e68"
  accent-light: "#2563eb"
  warning-light: "#92550e"
  danger-light: "#b42333"
  canvas-dark: "#17181c"
  surface-dark: "#212329"
  ink-dark: "#f3f5f8"
  muted-dark: "#adb4c0"
  accent-dark: "#679fff"
  warning-dark: "#f5c780"
  danger-dark: "#ff8991"
typography:
  font-sans: "system-ui, -apple-system, BlinkMacSystemFont, sans-serif"
  font-mono: "ui-monospace, monospace"
  title-size: "22px"
  body-size: "13.5px"
  small-size: "12.5px"
spacing:
  window-width: "460px"
  window-height: "500px"
  settings-sheet-width: "416px"
  settings-sheet-height: "400px / 436px"
  page-pad-x: "34px"
  settings-pad-x: "16px"
  card-pad-x: "16px"
  section-gap: "22px"
rounded:
  card: "14px"
  settings-card: "12px"
  pill: "9999px"
---

# Elyx 汉化助手 · 设计规范

> 2026-12-19 的已确认基线含本轮原生端精修补充。精修部分待用户验收。变量维护方向：**代码优先**（原生端维护于 `macos/Sources/`，Web 端维护于 `src/gui/web/app.css`，本文档记录权威约定并约束后续迭代不漂移）。

## Overview

### 范围与依据

- **产品与主要用户**：为 macOS 正版 Elyx 设计师提供零门槛、安全可回滚的简体中文汉化体验。
- **适用平台**：主力交付为 macOS 26+ (Apple Silicon) 原生 SwiftUI 桌面端（`460×500` 固定主窗口 + `416×400/436` 原生设置模态弹窗）；辅助交付为 `elyx-zh gui` 浏览器工作台（`src/gui/web/`）。
- **视觉方向**：严格遵循 **Apple macOS 26/27 Liquid Glass HIG** —— **纯净实底内容层 × 仅悬浮控制层使用原生液态玻璃**，克制、锐利、零噪音。
- **不采用的风格**：禁止全屏半透明毛玻璃底板、禁止玻璃叠玻璃、禁止手写实色渐变覆盖系统 `.glassProminent` 材质、禁止 AI 星星（`sparkles`）等模板装饰与「A/文」廉价双块图标。
- **品牌识别**：独立原创「深海午夜蓝 → 极光冰蓝 + 珍珠白立体流体丝带『文』」超椭圆图标（`macos/Resources/AppIcon-1024.png` / `AppIcon-Hero.png`），统一用于 Dock、Finder、`⌘Tab` 与主页正中主标。

## Colors

- **主题切换**：自动跟随系统浅色 / 深色模式（原生端依赖 `colorScheme` + 系统语义色；Web 端通过 `prefers-color-scheme: dark`）。
- **角色分工**：
  - 画布背景（`canvas-light` / 系统 `windowBackgroundColor`）：浅色纯净浅灰白、深色沉稳暗灰，与卡片形成温和层次。
  - 内容卡片表面（`surface-light` / 深色 `Color.white.opacity(0.055)`）：纯实底承载状态与设置信息，绝不叠加半透玻璃。
  - 强调色（系统 `accentColor` / `accent-light` / `accent-dark`）：仅用于主页唯一主操作按钮、正常状态指示点与低优先级新版本提示条轻底色。
  - 语义告警与危险色（`warning-*` / `danger-*`）：仅用于运行冲突提醒、异常日志与「还原为英文」确认按钮。

## Typography

- **字体栈**：原生端使用 macOS 系统 SF / PingFang SC 与系统等宽；Web 端使用安全通用族 `font-sans` 与 `font-mono`（零商用字库版权风险）。
- **层级**：主页状态标题 `22pt semibold`（紧字距 `-0.3`）、副标题与状态读数 `13–13.5pt`、次操作与路径辅助文字 `12–12.5pt`、日志正文 `12.5pt regular`、时间戳 `11pt secondary`；所有版本、时间与统计数字启用 `monospacedDigit()` / `tabular-nums`。
- **CJK 光学对齐规则**：因 SF Symbols 基于拉丁基线居中，在主页无框图标按钮内采用 `11.5pt` 图标配 `.offset(y: -0.25)` 与 `12.5pt` 汉字（无偏移）实现 `≤ 0.25pt` 垂直居中对齐。

## Layout

- **单主窗 + 原生小模态 Sheet**：唯一主窗口恒定 `460 × 500`（零 `NSToolbar`、仅左上角标准系统红黄绿灯，无第二套窗口红绿灯）；「设置」以原生 `.sheet` 模态弹窗（`416 × 400` 4 行态 / `416 × 436` 5 行态，随内容紧凑贴合零大块留白）附着于主窗口内弹出（四周保留微暗主窗边，顶部左侧标题「设置」、右侧原生 `.borderedProminent`「完成」按钮，支持 `⌘,` / `⌘2` 打开、`Esc` 逐层返回/收起）。
- **主页构图**：顶部通知槽（优先展示原版运行冲突提示，无冲突时按需浮现可忽略的新版本提示条）→ `68×68pt` 流体丝带「文」主标 → 结果优先大标题与副标题 → 单张双行状态实底卡 → 唯一主操作按钮 → 轻盈平铺次操作行（含「设置」入口，点击弹出设置模态窗）→ 固定高度反馈槽。
- **设置模态窗构图**：顶部栏自然高度（水平 `16pt`、垂直 `11pt` 内边距；左「设置」、右蓝色「完成」）+ 两张实底分组卡（`12pt` 圆角，卡 1：`pathRow 36pt` / `metaRow 32pt`，存在原版不兼容或副本路径冲突时在对应路径行下方就地展开紧凑告警；卡 2：最多 5 行，单行 `36pt`，分组间距 `10pt`），常驻 4–5 行一屏直出（`.scrollBounceBehavior(.basedOnSize)` 仅在叠加告警或反馈时优雅轻滚防裁切）；点「运行日志 ›」在同模态窗内页切换（左上角 `< 设置` 返回，杜绝双层 Sheet 套娃）。
- **Web 浏览器端**：`main` 固定透明 6px 滚动条槽与左右对称留白，消除展开/收起跳宽度；滚动时顶栏平滑浮现分隔线与标题。

## Elevation & Depth

- **两层克制体系**：
  1. **内容层**：浅色纯白实底 + `0.75pt` 极淡描边 + 轻阴影（`radius: 2, y: 1`）；深色微亮实底 + `0.75pt` 淡白描边。
  2. **悬浮控制层（唯一允许 Liquid Glass）**：主页主操作按钮（`.buttonStyle(.glassProminent)` / `.buttonStyle(.glass)`）及原位形变进度胶囊（`GlassEffectContainer` + `.glassEffectID`）；主窗口与设置窗口均不使用 `NSToolbar` 巨型圆形玻璃按钮。

## Shapes

- **分组内容卡片**：主界面卡片 continuous squircle `14pt` 圆角，设置模态弹窗卡片 `12pt` 圆角；
- **悬浮导航、主按钮与进度条**：全圆角 `Capsule()`；
- **App Icon**：标准 macOS 1024×1024（824×824 主体 + 100px 安全边距）连续曲率超椭圆。

## Components

| 组件 | 代码入口 | 规则与状态 |
|---|---|---|
| 设置小模态弹窗与内页日志 | `macos/Sources/ElyxZhHelperApp.swift`、`SettingsGlassView.swift`、`LiquidGlassViews.swift` | 主窗口彻底移除 `NSToolbar`，次操作行提供无框 `slider.horizontal.3` + `设置` 入口（支持 `⌘,` / `⌘2`）；点击弹出 `416×400/436` 原生 `.sheet` 模态弹窗（左「设置」、右蓝色「完成」），无第二排红绿灯；非修复态下只要存在受管副本（含 `ok` 与 `modified`），「重新汉化」常驻显示并在运行中、被外部修改、不可应用或任务锁定态置灰提示原因；点击「运行日志 ›」在同弹窗内页切入（左上角 `< 设置` 返回，右上角复制/清空/完成），`Esc` 逐层返回/收起；触发「重新汉化」或「检查汉化兼容性」自动关闭弹窗展示主窗进度 |
| 双行状态卡 | `macos/Sources/LiquidGlassViews.swift` | 右侧读数采用标准 macOS 右对齐（贴齐 `16pt` 分割线右端）。正常与中性状态用 `6pt` 实心点，只有告警保留淡色外圈 |
| 主操作与进度融合区 | `macos/Sources/LiquidGlassViews.swift` | 常态为原生 `.glassProminent` 胶囊；仅真实耗时任务（`apply`/`restore`/`verify`/`recover`）原位形变为 `244×56pt` 纤细进度胶囊（`4pt` 进度条，上下对称留白）；瞬时系统动作（打开访达/前往应用/退出应用）静默执行不闪进度条 |
| 进度读数 | `macos/Sources/HelperPresentation.swift`、`LiquidGlassViews.swift` | 已知阶段时左侧为短阶段名，右侧为等宽数字步数。运行中的进度取阶段中点，`5/5` 显示 90%。未知进度时滑块宽 36%，左端在轨道宽度的 0–64% 内往返，减弱动态时居中。收尾显示「正在更新副本状态」 |
| 平铺次操作行 | `macos/Sources/LiquidGlassViews.swift` | 无框 SF Symbol + 动词文字按钮（常态无背景框保住呼吸感，hover 浮现 `6%` 胶囊高亮，间距 `8pt`）；运行中显示 `power` 退出中文版 / `folder` 在 Finder 中显示 / `slider.horizontal.3` 设置，未运行显示 `folder` 在 Finder 中显示 / `arrow.counterclockwise` 还原为英文 / `slider.horizontal.3` 设置（低频「重新汉化」收纳至设置弹窗）；复制类瞬时提示 2 秒自动淡出且按页面隔离不跨页泄漏 |
| 内联还原确认 | `macos/Sources/LiquidGlassViews.swift` | 与状态卡同宽的实底卡。标题「将中文副本还原为英文版？」用 `13.5pt medium`。说明「官方原版不受影响。英文副本将保留在当前位置，再次汉化需另选位置。」用 `12pt secondary`，最多两行。操作为「取消」和红色危险主按钮「还原为英文」 |
| 发现新版本提示条 | `macos/Sources/LiquidGlassViews.swift`、`UpdateChecker.swift` | 仅在无原版运行冲突且发现更新稳定版时出现（低优先级于 `SourceRunningNotice`）；使用 `accentColor` `10%` 轻底 + `22%` 描边、`12pt` 圆角，提供「前往下载」与按 `tagName` 暂时忽略的 `xmark` 按钮，打开目标严格限定为对应仓库 Release 标签页 |
| 设置分组卡与行操作 | `macos/Sources/SettingsGlassView.swift` | 标准实底白卡（`12pt` 圆角）+ `14pt` 内缩分割线，上下两组纯文字标题统一左缘对齐（无冗余装饰图标）；路径点击复制并悬停展示全路径，若存在原版不兼容或副本位置冲突则在对应路径行下方就地展示橙色校验原因；「更改」「重新汉化」、两个「检查」与「助手更新」（检查 / 前往下载）均用右侧原生 `.bordered` 小按钮。副本位置不可改时禁用并用 `.help` 说明原因。未完成操作与助手更新均在原行反馈，只有「运行日志」整行可点击并显示 `chevron.right` |
| 内页运行日志 | `macos/Sources/SettingsGlassView.swift` | 在同一 `416×400/436` 设置模态弹窗内页切入（杜绝双层 Sheet 套娃），顶栏左侧 `< 设置` 返回，右侧提供原生 `.bordered` 复制/清空与 `.borderedProminent` 完成按钮；「复制」仅使用按钮态可重置 1.8s 反馈（离开日志页自动复位，不写入设置页 toast），任务执行期间禁用「清空」防止丢失在途日志；时间戳使用等宽数字与 `.secondary`，正文使用可选中的常规系统字体，统计数量用千分位 |

## Do's and Don'ts

- **应做**：后台自动感知刷新（切回前台 / Elyx 进程启停）保持非阻塞，绝不锁死或闪灰主次按钮；所有危险还原操作提供明确内联二次确认。
- **避免**：避免在内容卡片上套 `.glassEffect`、避免把单一项收进「更多」下拉菜单、避免用 `transition: width` 触发浏览器布局重排。

## Responsive & Accessibility

- **窗口生命周期**：遵循标准 macOS 习惯——点红灯或 `⌘W` 仅隐藏主窗口（`orderOut`）并留驻 Dock（后台汉化/恢复事务不受影响），点击 Dock 图标或 `⌘0` 秒速召回并静默刷新；仅 `⌘Q` 或 Dock 右键「退出」触发优雅排空退出。
- **键盘操作**：完整中文菜单栏支持 `⌘,`（打开/关闭设置模态弹窗）、`Esc`（每次退出一层，依次为设置内页运行日志、设置模态弹窗、主页待确认还原；系统文件面板 `NSOpenPanel` 打开时自动屏蔽设置快捷键并优先交由系统处理）、`⌘1`（主页）、`⌘2`（设置）、`⌘R`（刷新，忙碌或打开文件面板时通过 `validateMenuItem` 自动禁用）、`⌘0`（显示主窗口）、`⌘W`、`⌘M`、`⌘Q`。
- **确认生命周期**：AppKit 在窗口事件分发前处理 Esc，无需先聚焦控件。打开设置弹窗或通过红灯、`⌘W` 隐藏窗口即撤销尚未提交的还原确认，保留后台任务。系统文件面板和退出警告仍按系统规则处理。
- **减弱动态效果**：原生端通过 `@Environment(\.accessibilityReduceMotion)` 与 `HelperMotion` 统一降级位移/弹簧为短淡入或瞬切；Web 端通过 `@media (prefers-reduced-motion: reduce)` 关闭全部过渡动画。
- **读屏语义**：主标、状态读数与路径按钮均提供明确中文无障碍标签或提示。

## Motion & Assets

- **统一动效令牌**：
  - 原生端：`macos/Sources/HelperPresentation.swift` 中的 `HelperMotion`（`stateSpring`、`crossfade`）；
  - Web 端：`src/gui/web/app.css` 中的 `--ease`、`--dur-fast`（140ms）、`--dur-base`（180ms）、`--dur-slow`（220ms）、`--dur-spin`（900ms），进度条仅动画 `transform: scaleX(...)`。
- **图标与品牌资产**：原生 UI 统一使用 macOS SF Symbols；App Icon 为本项目原创 `macos/Resources/AppIcon-1024.png` 与 `AppIcon-Hero.png`，无第三方版权风险。

## Implementation Mapping

| 规范条目 | 代码唯一维护源 | 备注 |
|---|---|---|
| 原生主界面与操作区 | `macos/Sources/LiquidGlassViews.swift` | 代码优先 |
| 原生设置模态弹窗与内页日志 | `macos/Sources/SettingsGlassView.swift` | 代码优先 |
| 原生动效与展示格式化 | `macos/Sources/HelperPresentation.swift` | 代码优先 |
| 窗口生命周期、快捷键与系统监听 | `macos/Sources/ElyxZhHelperApp.swift` | 代码优先 |
| 只读更新检查状态机 | `macos/Sources/UpdateChecker.swift` | 代码优先 |
| Web 工作台主题与动效 tokens | `src/gui/web/app.css` | 代码优先 |

## Verification & Gaps

| 层次 | 范围 / 方法 | 状态与证据 |
|---|---|---|
| 格式与引用 | 官方 `design-md` CLI | `NOT EXECUTED`（本机未安装第三方 CLI，按模板结构人工核对） |
| 既有基线的静态视觉与动效扫描 | `preflight-visual` + `craft-ux-motion` + `preflight-fonts` | `PASS`（全 0 findings） |
| 旧版双页基线的原生浅色实屏 | 既有双页版主页、设置页、顶栏像素对齐（≤ 0.5pt） | `PASS`（2026-12-19 已实屏验收并经用户确认） |
| 旧版双页基线的原生深色实屏 | 切换 macOS 深色外观实拍旧版主页与设置页 | `PASS`（旧版主页与设置页对比度、暗色液态玻璃边光与主标阴影通过） |
| 本轮单主窗 + 紧凑模态弹窗实屏 | `dist-app/Elyx 汉化助手.app` 浅色实机运行主窗口（`460×500`）与收紧后的 `416×436` 设置模态弹窗 5 行叠加态（更新 `docs/images/helper-settings-light.png`）+ `npm run test:macos` 单元测试 | `PASS`（浅色实屏 5 行零大留白与原生单元测试通过；历史 `416×450` 弹窗记录已被本轮收紧版取代；本轮深色模态弹窗实屏与真实还原/重新汉化写操作未重复执行；`scan-visual.mjs` 不覆盖 Swift） |
