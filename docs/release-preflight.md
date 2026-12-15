# 发布新版本前置检查流程

本文档用于 GuanMo 发布新版本前的统一检查，目标是尽量提前发现功能回归、格式/编译问题、发布产物问题和 GitHub Actions 阻断项。

## 1. 确认发布范围

1. 确认当前版本基线和新版本号，检查以下文件版本一致：
   - `package.json`
   - `src-tauri/tauri.conf.json`
   - `CHANGELOG.md`
   - `README.md` 中存在的版本引用
2. 审计最近一个 tag 之后的全部提交，并按新功能、修复、优化、重构和构建分类整理 Release Notes：

   ```powershell
   git describe --tags --abbrev=0
   git log <最近一个tag>..HEAD --oneline
   ```

3. 检查工作区状态。已有用户修改不得混入版本提交；发布前应只保留本次版本明确需要的文件。

## 2. 执行本地完整质量门禁

在版本提交和打 tag 前执行：

```powershell
npm run check:release
```

该命令覆盖：

- Store 边界检查
- ESLint
- TypeScript 类型检查
- 全部 Vitest 测试：`npm test`
- Web 构建和体积检查
- Rust `fmt`、Clippy、测试和编译检查

命令失败即停止发布，必须修复后从失败项重新执行。

## 3. 执行变更相关专项检查

根据最近 tag 之后实际变更的模块补跑专项检查。以下项目已分别被 `npm run check:release`、`npm test` 或 `npm run tauri build` 覆盖，不要重复执行：

- 全部 Vitest 测试：`npm test`
- Web 构建和 Web 体积检查：`npm run build`
- 桌面前端构建和桌面体积检查：`npm run tauri build` 内部的 `npm run build:desktop`

涉及跨模块功能、核心阅读链路或 AI 功能时，补跑以下未被基础门禁覆盖的专项检查：

```powershell
npm run test:ai-http
npm run test:selection-context
npm run test:session-restore
npm run test:markdown-math
```

涉及文件访问、RAG、更新检查、提醒、冷启动、编辑器性能或 Agent 评测时，还必须执行对应的 `npm run test:*` 检查。专项检查不能用代码阅读代替，未执行的项目必须标记为 `NOT TESTED`。

本次 v1.7.2 候选提交已有以下自动化覆盖，可直接复用，不要为同一行为重复新增测试：

| 行为 | 现有测试覆盖 |
|---|---|
| AI 助手字号、设置持久化和主题配置兼容 | `tests/settings/settingsCompatibility.test.ts`、`tests/agent/aiPanelInteractions.test.tsx` |
| 自定义主题管理 UI、校验、槽位管理和启动恢复 | `tests/settings/ThemeManager.test.tsx`、`tests/settings/appearanceRegistry.test.ts`、`tests/settings/startupTheme.test.ts` |
| 阅读成果检索、引用、详情和原文入口 | `tests/agent/readingArtifactReferences.test.ts`、`tests/agent/readingArtifactTools.test.ts`、`tests/agent/ReadingArtifactCenter.test.tsx` |
| Ctrl+滚轮字号、启动位置和对照阅读位置 | `tests/editor/previewTabSwitchRegression.test.tsx`、`tests/editor/readingPositionSession.test.ts` |
| 空白拖选批注入口 | `tests/markdown/MarkdownPreview.readingMarksUi.test.tsx` |
| 单/双波浪号解析 | `tests/markdown/MarkdownPreview.gfm.test.tsx` |
| 各入口新建文档进入编辑模式 | `tests/editor/TabBar.newDocument.test.tsx`、`tests/editor/documentModelContract.test.ts` |

## 4. 对齐 GitHub Actions

GitHub Release 由推送 `v*` tag 触发，实际包含三个阶段：

1. `security-check`：在 Ubuntu 安装依赖后执行 `node scripts/pre-push-check.mjs --release`。
2. `quality`：执行 Lint、类型检查、全部前端测试、Web 构建、Rust fmt、Clippy、Rust 测试和 Rust check。
3. `release`：在 Windows 上执行 `npm run tauri build`，生成 NSIS、MSI 和免安装 ZIP，并创建 GitHub Release。

因此本地至少必须确认以下检查通过。仅改应用版本号时，`npm run tauri build` 的通过记录可按第 5.5 节复用。

```powershell
npm run check:release
npm run tauri build
git diff --check
```

## 5. 发布前 Windows 实机验收

完成第 2 至 4 节的质量门禁、变更专项检查和构建后，构建带桥 Release 测试包，并对同一候选源码先完成测试包全面验收，再完成正式候选包人工关键验收；两者均须在创建 tag 或执行远程发布操作前完成。原有安全校验及发布后验收均继续执行。任一必检项为 `FAIL` 或 `NOT TESTED` 时不得继续发布；修复后重建受影响产物，重跑受影响的自动化检查和实机项目。源码、依赖、构建配置或候选版本发生变化时，评估并重做受影响的验收，不能沿用不匹配的结果。

仅应用版本号发生变化时，按第 5.5 节判断是否需要重新构建和验收。

### 5.1 产物与安全边界

- **Release 测试包**：与正式候选包使用同一候选源码、版本、依赖锁定和 Release 编译优化；只允许为调试桥、独立测试标识及必要隔离引入可说明的差异，记录差异和构建方式。测试包仅供本机验收，不作为安装包、ZIP、Release 资产或其他公开产物交付。
- **正式候选包**：使用正常发布配置构建，不包含调试桥入口、指令或调试 chunk，不放宽正式构建的安全和体积检查。记录两个产物的版本、源码提交及文件哈希；测试包通过不能视为正式包通过。本地候选包与 CI 最终发布包分别取证，不能宣称二者字节相同。
- 测试包必须隔离应用标识、配置、SQLite 和 WebView2 profile，只使用匿名夹具和专用测试数据；不得连接正式实例、读取或清理真实用户数据，也不得绕过文件、模型或网络授权。调试通道仅限本机、当前测试会话和受限命令；测试结束后正常关闭。报告和截图不得包含密钥或真实用户数据。
- `npm run --silent debug:bridge` 仅启动开发实例；`npm run --silent debug:bridge:release-test` 构建并启动本机隔离的 Release 测试包。每次验收都须确认独立应用标识、配置、SQLite 与 WebView2 profile，并单独验证正式构建排除调试桥；不得把开发实例或普通正式包冒充测试包，也不得为通过检查而放宽正式包门禁。

### 5.2 测试包全面验收

测试包的业务验收只通过调试桥执行，使用桥接白名单命令及其支持的界面点击、截图，并以命令回执和最终业务状态、文件或数据库结果共同判断；桥接命令成功不代表实际按钮或原生交互可用。下列项目为每次发布的最低范围；结合最近 tag 后的改动及其影响面追加可通过桥接验证的功能、异常、兼容和回归场景。必检业务路径缺少桥接能力时记为 `NOT TESTED`，先补齐并验证桥接能力，不以其他方式操作测试包替代。

- [ ] **启动与恢复**：启动、关闭、重启；恢复已打开文档、标签页、工作区和阅读位置，检查应用可操作且无白屏或卡死。
- [ ] **文档与文件**：用匿名 `.md` 文件验证打开、新建、编辑、保存、切换、重新打开与落盘内容；验证未授权路径被拒绝及授权后的正常访问。
- [ ] **阅读与编辑**：编辑/预览切换、Markdown 渲染、搜索定位、滚动与阅读位置；创建、编辑、删除阅读标记并检查持久化和来源定位。
- [ ] **AI 与上下文**：使用真实远程 API 和模型验证发送、流式回复、取消、历史恢复，以及选区和已授权文档附件上下文；检查失败或取消后的状态和提示。不得使用 Ollama 或模拟模型结果代替真实模型验收。
- [ ] **阅读成果与检索**：创建或取得匿名阅读成果，验证列表、详情、引用、来源定位和重启后持久化；本版本涉及 RAG、知识库或记忆时，追加真实模型及相关索引、检索、更新和失败恢复场景。
- [ ] **设置与主题**：通过桥接修改代表性设置和主题，重启后检查持久化；按需使用桥接截图留证。
- [ ] **本版专项**：通过桥接覆盖本版本新增、修复和受影响的业务路径，包含关键失败路径及旧数据兼容；用匿名临时数据验证迁移或恢复，不清空或重建正式数据。无法由桥接覆盖的原生交互和视觉项按下节人工验收。

真实模型验收前，由用户在隔离测试实例中填写 API Key 并选择可用的远程模型；这一配置步骤不作为测试包业务验收，不要求用户在聊天中发送密钥。未配置或服务不可用时，相关项记为 `NOT TESTED`，等待配置或恢复后重验，不以模拟结果替代。原生选择器、真实拖放、鼠标选区、焦点、快捷键和视觉表现不由测试包中的桥接业务结果推定通过，按本版实际涉及范围纳入正式候选包人工验收。

### 5.3 正式候选包人工关键验收

由用户在 Windows 上操作不带调试桥的正式候选产物，至少完成以下检查；使用匿名测试文件，不覆盖真实数据。根据本版改动追加关键的原生交互、视觉或业务场景。

- [ ] 启动应用并确认首屏可用；正常退出和重启。
- [ ] 打开匿名 Markdown 文件，编辑、保存，核对文件内容；重启后确认文档或会话恢复。
- [ ] 切换编辑与预览，确认基本渲染和交互；人工检查本版关键变化，以及本版涉及的原生选择器、拖放、鼠标选区、焦点、快捷键和视觉表现。
- [ ] 本版涉及安装、升级或文件关联时，在隔离环境验证对应流程和升级后已有匿名数据可读。

人工验收必须由实际执行者逐项报告结果；未完成项目标为 `NOT TESTED`。测试包的桥接结果、自动构建和 Web 测试均不能代替这一步。

### 5.4 验收记录

分别记录测试包和正式候选包的版本、源码提交、构建方式、产物哈希、Windows 环境、测试时间、测试方式、每个项目的结果和可复核证据，以及未覆盖项和失败原因。真实模型只记录供应商/模型及结果，不记录 API Key、请求正文或回复原文。对截图、日志和临时文件按匿名测试资料处理。正式候选包的人工结果由执行者确认；测试包与正式候选包结论分开汇报。

### 5.5 仅改应用版本号时复用验收

- 分别以已验收的 Windows 产物对应源码为基准，核对到待发布版本的实际差异（含构建时未提交的修改）。应用构建输入只允许变更 `package.json`、`package-lock.json` 根包、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 中 guanmo 自身及 `src-tauri/tauri.conf.json` 的应用版本字段。确认各处版本一致。纯文档和不影响构建的发布后置校验不改变验收范围。
- 符合条件时可直接复用各自已通过的本地构建和实机项目，无需为改号重新打包、启动或重测。记录实际受测版本、源码、产物哈希、差异及复用项目，不将旧包记为新版本产物。无法确认基线、涉及版本驱动的迁移或升级行为、业务代码、依赖或构建配置变化时，按第 5 节复验受影响部分。
- 未测或失败项不得转为通过。质量门禁、发布安全校验及发布后人工验收仍须执行。最终版本由 Windows CI 在构建后、创建 Release 前核对标签、主程序版本及安装包文件名，异常时停止发布。

## 6. 远程操作安全边界

- 实机验收完成后，在版本提交完成、创建 tag 前执行 `node scripts/pre-push-check.mjs --release`，检查最终待发布内容；失败时不得继续。若校验或其他步骤导致候选源码、依赖或构建配置变化，按第 5 节重验受影响项目，并在最终版本提交后重新执行校验。
- 本地检查、构建和提交不等于已获准推送。
- 首次收到“发布/推送/tag”要求时，只执行发布前校验并报告结果；必须等待用户再次明确确认，才能进行对应远程操作。
- 禁止强制推送；不得使用 `--no-verify` 绕过检查。
- 未经明确授权，不得推送 tag、创建或修改 GitHub Release。

## 7. 发布后验收

tag 触发 GitHub Actions 后，确认以下项目全部通过：

- `security-check` 通过
- `quality` 通过
- Windows Tauri 构建通过
- GitHub Release 成功创建
- Release 包含 `.exe`、`.msi` 和免安装 `.zip`
- Release Notes 与实际提交一致

自动化通过后，必须提示用户使用实际发布的 Windows 产物完成以下人工验收。发布前的本地候选包结果不能代替对 CI 发布产物的验收。人工验收没有通过或没有执行时，只能报告 `NOT TESTED`，不得报告发布验收完成。

### 人工验收清单

- [ ] 使用实际发布的 EXE、MSI 或便携版启动，确认首屏、正常退出和重启。
- [ ] 打开匿名 Markdown 文件，编辑、保存并核对落盘内容；重启后检查恢复及编辑/预览切换。
- [ ] 人工抽查本版关键变化及其涉及的原生交互和视觉表现；涉及安装、升级或文件关联时，在隔离环境验证对应流程及匿名旧数据可读。

测试包的本版专项应通过桥接覆盖相关业务。例如涉及 v1.7.2 所列变化时，覆盖 AI 字号、自定义主题、阅读成果、批注、波浪号解析、新建文档和阅读位置；涉及窗口布局时由人工检查窄窗口与全屏。不得把这些版本相关项目无条件重复列为所有版本的发布后人工必检。

流程结束时，必须向用户明确列出未完成的人工项目，并使用以下结论之一：

- `人工验收：PASS`：清单已实际完成且通过。
- `人工验收：FAIL`：清单中存在明确失败项，停止发布或修复后重验。
- `人工验收：NOT TESTED`：未执行真实桌面验收，不得宣称发布流程完成。

## 8. 结果记录

每项检查只能记录为：

- `PASS`：已实际执行且通过
- `FAIL`：已实际执行但失败
- `NOT TESTED`：本次未执行

不得用“应该可以”或代码阅读结果代替 `PASS`。
