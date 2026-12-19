# 参与贡献（Contributing）

感谢你关注 **elyx-zh-cn**！社区一起把每一处菜单、弹窗和提示打磨到“像原生中文软件一样自然”，正是本项目的核心价值。

## 一、提交译文纠错或润色（最欢迎！）

如果你在使用中文版 Elyx 时发现以下问题：
- 翻译生硬、带有明显英文直译腔；
- 不符合国内设计师习惯（例如 Figma / Sketch 常见术语差异）；
- 按钮、侧边栏或检查器窄栏中出现文字截断或异常换行；
- 存在漏翻或误翻专业词。

你可以选择以下任意一种方式参与：
1. **提 Issue（零门槛）**：在 GitHub Issues 选择「译文纠错与润色」模板，说明看到的中文文案、出现位置与你的建议译文即可（若附截图请裁剪为局部区域并隐去个人项目与账号信息，无需粘贴官方完整英文句子）。
2. **直接提 PR 改词典**：
   - 词典按界面域拆分在 `locales/zh-CN/` 下：`menu.json`、`commands.json`、`inspector.json`、`settings.json`、`dialogs.json`、`wizard.json`、`common.json`。
   - 术语规范与保留词见 `glossary/protected.json`、`glossary/design.json`、`glossary/technical.json`。

### 修改词典时的 4 条硬规则
1. **不要改动 `messageId` 键名**，只修改对应的 `text` 字段。
2. **严格保留所有占位符**（如 `{0}`、`{1}`）的数量和序号，也不要删掉拼接片段刻意保留的前导/尾随空格。
3. **尊重术语表与编辑约定**：自动保护词以 `glossary/protected.json` 为准（如 `Elyx`、`Agents`、`Jets`、`Token`、`CLI`、`Git`、`MCP`、`Pro` 等），同时编辑风格约定保持 `Agent`、`Jet`、`Figma` 等常见专业词为英文原样；中英之间留一个半角空格，中文标点统一用全角（`（）`、`“”`、`…`）。
4. **本地跑通测试后再提 PR**：
   ```bash
   npm run typecheck && npm test
   ```
   测试会自动校验全部 JSON Schema、规则覆盖率与占位符完整性。

---

## 二、适配 Elyx 官方新版本

当 Elyx 发布新版本时，可以按以下只读比对流程增量更新：

```bash
npm run build

# 1. 在新版本官方原版上执行只读提取（输出在仓外 ~/Library/Application Support/ElyxZh/）
node dist/src/cli/index.js extract --app /Applications/Elyx.app

# 2. 对比旧版 Profile，查看新增、变更与移除的文案规则
node dist/src/cli/index.js diff --profile macos-arm64-1.0.1 --app /Applications/Elyx.app

# 3. 补齐新版本 Profile 与新增中文词条后执行完整只读校验
node dist/src/cli/index.js verify --app /Applications/Elyx.app --locale zh-CN --profile <new-profile-id>
```

---

## 三、合规与安全红线（PR 必查）

- **严禁提交**任何 Elyx 官方安装包、`app.asar`、原始英文句子、官方图标、商业字体或绕过授权/签名检查的代码。
- 所有运行态快照、提取报告和事务状态必须写入仓外 `~/Library/Application Support/ElyxZh/`。
- 生产代码与测试单文件不超过 800 行，保持零循环依赖；提交前确保 `npm run typecheck && npm test` 全绿。
