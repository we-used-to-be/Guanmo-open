# 观墨评审与验收参考

复杂变更和独立评审按需查阅。日常开发自行验证，无需启动独立 Reviewer 或填写固定模板。

## 影响范围与回归

从任务目标、实际 diff 和已有证据出发。根据触发条件、影响范围、可恢复性选择检查深度。保留用户已有修改，区分本次引入的缺陷与既有问题。工具可选用 Git、符号搜索、知识图谱或 OCR，核实遗漏的删除项、测试和契约。

- 共享状态、文档模型或缓存关注状态归属、失效时机、锚点和偏移量。参照 [状态所有权](architecture/state-ownership.md)。
- 生命周期、异步和快速切换关注清理、取消、并发、迟到结果、旧实例释放与恢复。验证受影响的消费者。
- 持久化、文件写入、权限、原生命令和迁移关注失败回滚、旧数据可读性、授权范围和真实桌面行为。
- 多任务集成关注共同修改的入口、状态和调用顺序。按合并后的行为验证，避免仅依赖各自的局部结果。

## Smoke Regression Gate

涉及界面或共享入口时，检查相关页面能进入、完成首次渲染、基础交互和往返切换，排查白屏、卡死及未捕获异常。按影响面选择定向验证或 Core Smoke。

## Core Smoke Suite

`npm run test:smoke` 在模拟宿主下挂载桌面 React 应用，覆盖匿名文档、编辑、预览、分屏、全屏、设置、知识库、工作区及标签往返等入口。原生启动、WebView2 视觉表现、文件授权与保存、SQLite 正确性和真实联网需单独验收。

## 独立评审

仅在用户明确要求时调用独立 Reviewer，保持只读。按影响报告缺陷的位置、触发路径、预期、实际后果和证据。区分已确认缺陷与待验证风险，无缺陷可直接说明。高置信度严重缺陷、明确的实质回归或未满足的强制门禁阻塞验收。实现方可修复任务内确认的问题，并复验受影响路径。

## Verification Commands

根据现有证据和风险选用。资源不足时说明缺口，不清理用户产物或放宽门禁。发布和远程操作单独遵守项目安全流程。

| Area | Command | 适用条件（不自动触发） |
|---|---|---|
| TypeScript typecheck | `npm run typecheck` | 任何 `src/`、`tests/`、Vite 或 TypeScript 配置修改 |
| Lint | `npm run lint` | 任何前端、测试或构建配置修改 |
| Frontend unit/component tests | `npx vitest run <相关测试文件> --maxWorkers=1`；`npm test` | 有具体交互或逻辑回归风险时选定向测试；全量按回归风险、CI 或发布要求选择 |
| Core Smoke | `npm run test:smoke` | 跨入口回归、共享基础设施或多任务集成 |
| Smoke typecheck | `npx tsc -p tests/smoke/tsconfig.json --pretty false` | Smoke 测试 / 守卫修改；覆盖测试代码及其实际引用的源码类型，不替代既有应用 typecheck |
| Web build | `npm run build` | Web 入口、部署、构建配置或产物边界需要构建结果验收时；普通共享前端修改或 Review 不自动执行 |
| Desktop frontend build | `npm run build:desktop` | 桌面产物、加载边界或体积变化需要构建结果验收时；普通桌面 UI 修改或 Review 不自动执行 |
| File authorization | `npm run test:file-access` | 文件选择、打开、读写、删除、重命名、工作区、拖放、assets 或路径恢复修改 |
| Session restore | `npm run test:session-restore` | 最近文件、收藏、持久化标签页或启动恢复修改 |
| Database/runtime schemas | `npm run test:runtime-schemas` | SQLite row、备份 JSON、迁移、schema 解码或持久化字段修改 |
| RAG incremental index | `npm run test:rag-index` | 文档索引、chunks、embeddings、队列或增量刷新修改 |
| RAG query boundary | `npm run test:rag-query` | RAG 查询、后台索引、TopK、scope 或性能边界修改 |
| AI HTTP transport | `npm run test:ai-http` | 对话、Embedding、模型、联网搜索、Origin 授权或 Rust HTTP 代理修改 |
| Update behavior | `npm run test:update-version` | 版本比较、Release 响应或更新检查修改 |
| Toast/reminder timing | `npm run test:toast` | Toast 去重、暂停计时或更新提示状态修改 |
| Selection/context routing | `npm run test:selection-context` | 选区、上下文、AI 路由或 Agent 输入边界修改 |
| Bundle budget | `npm run check:bundle:web` / `npm run check:bundle:desktop` | 对应 Web/Desktop 产物或依赖边界修改 |
| Rust format | `cargo fmt --manifest-path src-tauri/Cargo.toml -- --check` | Rust 源码或 Cargo 配置修改 |
| Rust lint | `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --all-features --jobs 1 -- -D warnings` | 具体 Rust 风险需要编译器诊断且轻量检查不足时；日常 Review 不自动执行 |
| Rust tests | `cargo test --manifest-path src-tauri/Cargo.toml --all-targets --all-features --jobs 1` | 发布门禁或用户明确要求全量 Rust 测试时；其他情况仅在具体风险需要时选择最小定向测试 |
| Rust check | `cargo check --manifest-path src-tauri/Cargo.toml --all-targets --all-features --jobs 1` | 跨层编译契约确需验证且无可复用结果时；日常 Review 不自动执行 |
| Release quality gate | `npm run check:release` | 发布前或用户明确要求完整门禁时 |
| Tauri installer | `npm run tauri build` | 安装包、Tauri bundle、版本或发布产物修改 |
| Push safety | `node scripts/pre-push-check.mjs` | 仅在用户明确要求推送时，作为推送前安全校验 |
| Release safety | `node scripts/pre-push-check.mjs --release` | 仅在用户明确要求发布/tag 时，作为发布前安全校验 |

CI 的基础质量门禁由 `.github/workflows/quality.yml` 执行：Lint、TypeScript、前端测试、Web 构建以及 Rust fmt、clippy、test、check。发布工作流还执行安全校验和 `npm run tauri build`。

## Critical Invariants

- 桌面业务主读写存储只能是 SQLite；Web 端不得初始化 SQLite 或 IndexedDB。
- SQLite 原子写入必须由 Rust command 持有同一个 SQLx 事务句柄；文档索引、候选记忆确认和备份导入失败时整体回滚。
- 旧 IndexedDB 只能只读检测并引导独立迁移工具；不得在主程序中自动迁移、合并、覆盖或删除旧库。迁移必须先备份，并通过完整性/外键检查和冲突报告交付候选库。
- `chat_messages.parent_id` 是回复与用户消息的持久化关联；历史渲染和分页不得按角色、时间或相邻顺序猜测配对。
- 文档文件仅限大小写不敏感的 `.md`；文件操作必须经过 `useTauri.ts` 与 `FsAccessState` 约束的 Rust command，前端参数不得扩权。
- 工作区、最近文件、收藏、会话恢复、系统文件关联和拖放必须遵守同一文件授权边界；Markdown 同级 `assets` 不得升级为通用工作区。
- 桌面对话、Embedding、模型列表、联网搜索和更新检查必须经 `externalHttp.ts` 与 Rust 代理，不得回退到浏览器直连。Web 端误调用桌面专属能力必须抛出 `UnsupportedCapabilityError`。
- Rust HTTP 代理必须保持方法、Origin、DNS/IP、请求头、重定向和资源限额校验；公网只允许 HTTPS，未经授权的危险地址必须拒绝。
- RAG 更新必须事务化；未变化块复用旧 ID/向量，消失块及向量删除，失败时保留旧索引；初始化失败必须降级为关键词检索。
- 记忆注入只允许 active 且未被其他 active 记忆替代的记录，并按全局作用域过滤；项目记忆在设置中管理；基础检索不得无条件读取全部 embedding。
- 更新检查使用 Tauri 当前版本、GitHub Releases `latest` API 和 24 小时缓存；不接入自动安装，下载链接只能通过系统浏览器打开。
- Web 与 Desktop 构建入口、能力边界和体积预算必须分离；桌面构建不得产出 `markdownPreview.worker-*` 独立脚本。
- 测试 fixture 必须匿名化；文件和 SQLite 测试只能使用临时目录、临时数据库，不得读取真实用户数据。

## Compatibility Requirements

- Node.js 使用 `package.json` 声明的 `>=22`；依赖安装使用 `npm ci` 和现有 lockfile；Rust 使用 stable toolchain。
- SQLite schema 使用 `PRAGMA user_version` 和已有迁移/回填逻辑兼容旧数据；不能用清空正式库解决升级问题。
- 旧 Base URL、模型名和 API Key 保持兼容；首次使用自定义 API 或本地模型仍须经过 Origin 授权。
- `file-access-grants.json`、旧版工作区/最近文件/收藏/标签页/RAG 来源迁移必须保留可恢复路径和一次性迁移边界。
- 性能报告当前 schema 为 v2，读取旧报告必须保留 v1 字段兼容；报告不得包含完整路径、文档/对话内容、凭据或用户名。

## Human Acceptance Hotspots

- 原生 Tauri 中实际验证文件选择、打开/保存、删除/重命名、拖放、系统文件关联、工作区授权、最近文件和会话恢复。
- 使用匿名临时数据验证 SQLite 备份导入、旧库迁移候选库、冲突报告和失败恢复；自动测试不替代真实桌面流程判断。
- 实际验证自定义 API/本地模型授权、流式对话、联网搜索、更新提示和系统浏览器打开链接。
- 实际验证 Markdown 预览、预览内编辑、目录/滚动同步、大文档交互、主题和 Web/Desktop 能力边界。
- 对本次 Regression Surface 命中的用户可见页面执行最小人工 Smoke：至少确认能进入、能首屏渲染、不会白屏 / 卡死、返回后主应用仍可操作。
- 人工检查安装包启动、文件关联、升级后数据可读性和发布产物；自动构建通过不等于安装器验收完成。
