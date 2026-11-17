# 观墨阅读成果来源重新关联｜阶段任务

## 当前状态

- 当前阶段：阶段 1–4 已完成；阶段 3 的 Windows 重解析点竞态压力测试和 UNC 根事务验收已通过。后续新需求另行立项。
- 上次执行结果：隔离 Windows Tauri 中完成有成果根迁移、候选变化拒绝、重启后人工勾选恢复重试、并发重解析点切换防越权读取，以及 UNC 根下候选核验和 SQLite 提交。阶段 4 的 SHA-256 建议和人工确认也已完成。SQLite 仍为持久化源，备份格式未变。知识图工具在本会话不可用。
- 验证结果：阶段 3 定向 Vitest 4 文件、38 项 PASS；`npm run test:file-access`、`npm run typecheck`、定向 ESLint、`npm run test:smoke`（10 项）、Rust 工作区事务过滤测试（2 项）、Rust 路径安全测试、`rustfmt --check`、`git diff --check` 均 PASS。阶段 4 定向 Rust 5 项、前端 32 项、类型检查、文件授权检查、定向 ESLint、Rust 格式检查均 PASS；匿名 260 个 Markdown 文件收益对照中旧扫描中位数 53 ms、新哈希扫描 68 ms。Windows 竞态与 UNC 新证据见下方终验补记。
- 限制：多个 AI 来源的目标路径和行范围相同时无法区分，拒绝关联并提示。1 万块/5 千标记合成索引测试，旧版中位数约 6.9 ms、新版约 78 ms，实际桌面性能 NOT TESTED。
- 阻塞问题：无。
- 阶段 2 限制：多位置 AI 成果按成果整体勾选，只有核验通过的位置参与提交；无法可靠定位的位置保留原路径并提示人工处理。真实外部改名采用系统文件操作，应用内改名通过真实 Tauri 的服务入口验证。
- 阶段 3 进度：已实现 root ID 条件替换、重复/重叠检查、旧树结果隔离、根内候选核对、跨文件事务、预览勾选 UI 和持久化重试；有成果失败—重启—勾选重试、重解析点切换并发检查和 UNC 根事务均通过匿名 Windows Tauri 验收。
- 阶段 4 进度：已接入受限 SHA-256 候选扫描、20 秒超时、最多 10 条结果、独立取消、前端推荐与手动回退；匿名 Windows Tauri 已验证候选推荐、逐条核验和明确确认。旧引用扫描收益、定向自动化及基本门禁已完成。
- 下一阶段：无；阶段 1–4 已完成验收。
- 工作区基线：计划落笔前已有 `src/components/ai/AiPanel.tsx`、`src/hooks/useAiChat.ts`、`tests/agent/aiPanelInteractions.test.tsx` 未提交修改，视为用户改动。默认任务文件 `AI_IMPLEMENTATION_PLAN.md` 属于 Agent 上下文管理任务，继续保留其状态和延期验收记录。本文件单独管理重关联任务。

## 项目目标与交付顺序

Windows 桌面用户在资源管理器改名、移动 Markdown 或搬迁工作区后，可以找回阅读成果来源。已有批注、高亮、AI 成果、原始引文、收藏与分类始终可保留。完成文件关联与找到原文位置分别反馈，只有坐标有核验依据时才跳转或高亮。

单条恢复先建立可独立验收的闭环，同一旧文件批量恢复随后复用其匹配和提交契约。阶段 1–2 可合并为一次产品交付。工作区迁移与自动推荐分别验收，保留前两阶段的手动入口。

## 技术栈与已核实基线

- React / TypeScript / Zustand，Markdown 全文模型和虚拟预览，Windows Tauri / Rust `FsAccessState`，SQLite / SQLx，Vitest。SQLite schema v4，数据备份格式 v1。
- `reading_marks` 按规范化路径派生 `documentId`，保存 `DocumentRange`、UTF-16 全文偏移、可见引文和上下文。严格解析器支持按引文恢复。`readingMarkNavigation.ts` 在解析失败时仍用旧偏移，`MarkdownPreview` 使用的高亮索引存在跳过引文校验的坐标路径。新关联不能沿用这些兜底作为命中证据。
- AI 主来源由 `reading_artifacts.source_*` 列存储。`structured_content` 还保存 `references`、`originalSelections`、`sourceCandidates` 和 `referencedSourceIds`。读取时会从原始选区补来源，无法靠只改主路径覆盖多来源成果。普通跳转主要依赖行号，AI 解读定位存在首个引文命中及旧行号兜底。部分 `source_quote` 是标题。现有变更提示查询知识库索引哈希，可能滞后或缺失。
- 成果中心把无路径、存在性检查失败和权限异常合并为「来源文档不可用」，禁用跳转。`requestSelectedPathAccess` 与 `requestWorkspacePathAccess` 要求选择原路径。通用选择器在选定新路径时登记并持久化授权。
- 应用内 `renameFileEntry` 已更新标签、最近文件、收藏，Rust 会转移已有精确文件授权。现行流程不更新 `reading_marks` 和 AI 成果来源。工作区可以添加、移除、重试，当前没有保留原 root ID 的根目录替换动作。工作区内文件及目录改名后，刷新文件树只反映新目录结构。
- 备份 v1 通过单个 Rust 事务导入成果、标记和整理记录，旧备份可缺少后加字段。成果和标记同 ID 导入会替换原行。备份路径不会授予文件访问权限。

## 共同约束与产品默认

- 实施前读 `AGENTS.md`、开发总指南相关段落、`docs/AI_REVIEW_PROJECT.md`、`docs/architecture/state-ownership.md`、`docs/agent-contracts/{file-access,database,markdown-editor,ui,modal,ai-selection}.md` 及全局接口和兼容指南。涉及 Rust、SQLite、共享状态时先查知识图，再以当前代码核实影响范围。后期涉及索引、记忆或启动时补读对应契约。
- Markdown 读取统一经 `useTauri.ts` 和受限 Rust 读路径，扩展名大小写不敏感，UTF-8，上限 1.5 MiB。旧路径、备份路径、前端传入路径或相似内容不能扩权。桌面限定，Web 保留现有能力边界。
- SQLite 是成果来源关联的持久化数据源。保持 `mark:<id>` / `ai:<id>`、正文、笔记、颜色、创建时间、收藏和分类。以原行局部更新保留整理记录，禁止删除重建。原文、目标文件及编辑草稿均不得因重新关联被写入。聊天历史和 AI 原始引用快照保持历史事实。
- 单条或批量的匹配和提交按成果 ID、旧来源身份和候选内容版本核对。内容、路径解析结果或成果在核对后变化时重新核对，拒绝旧请求，失败时不留下部分成果更新。取消后丢弃核对数据，应用切换或再次选择后忽略迟到结果。现有选择器一旦选定可能已保存授权，取消关联不会撤销该授权。若要取消也撤销授权，另议临时只读方案。
- 首版仅允许核验到可靠位置的成果重关联。证据不足时继续显示成果和原引文，保留原关联。可另议「仅打开文件」状态及人选新位置，禁用旧坐标伪装精确恢复。旧备份同 ID 导入沿用现行替换规则，旧路径可能随旧快照恢复，备份验收须覆盖并说明。
- 成果和授权变化使用各自的数据边界。备份 v1 优先兼容，首版优先沿用现有 SQLite schema。若遇到旧格式无法表达新语义，先给出向后兼容方案，再决定是否迁移。仅读已授权数据，不扫描整盘、不调用模型匹配。
- 预计阶段 1–3 为 HIGH / L3，阶段 4 按实际改动判级。使用临时文件、临时数据库与隔离桌面数据目录。高风险阶段按项目规则执行 `npm run test:smoke` 及定向验收。Core Smoke 不代替真实 Windows Tauri 验收。涉及预览共享链路时先按仓库规则记录同机基线，验证实际影响。未经授权不做模型 Review、提交、推送和发布，不启用 Trellis。

## 阶段计划

### 阶段 1｜单条成果重新关联

- 交付：从一张失效卡片选一个新 `.md`，核对后恢复一个批注或高亮，或恢复一条 AI 成果中的所选本地来源。AI 可包含多个位置，仅应用核验通过且用户明确确认的位置。详见「当前阶段详细任务」。
- 验收：原样移动、改名及有可靠锚点的内容变更可以恢复。失配、取消、并发、备份和 Windows 重启验收均通过后结束阶段。
- 暂缓：批量、工作区根替换、目录监听、模糊自动迁移、修改现有聊天或索引流程。

### 阶段 2｜同一旧文件批量恢复与应用内改名同步

1. **旧文件范围。** 从已完成单条核对的流程提供「检查此旧文件的其他成果」。按规范化旧路径从 SQLite 查全，覆盖批注、高亮、AI 主来源和局部引用。去重同一成果的同一位置，并排除仅有文件名的旧记录。不得从当前页、当前筛选结果或前端缓存推断完整范围。
2. **一次核对、一批提交。** 每份候选文件只需读取和解析一次，逐条判断内容证据。列表显示可恢复、需人工核对和数量，用户明确勾选后提交。Rust 校验确认清单与数据库最新记录，对选中且核验通过的条目同事务更新。冲突或中途失败则整批回滚，已确认列表不得被后台新增记录扩张。
3. **接入应用内改名。** 从 `fileEntryActions.ts` 接入已知新旧路径，复用现行重命名和授权转移。对已知改名可更新来源文件身份，但继续独立验证文本锚点。锚点不可靠时不能产生错误高亮或跳转。若现有表示无法安全容纳「新路径已知、锚点未定位」，保留该条原关联并提示人工处理。磁盘重命名与 SQLite 不是同一事务，若磁盘改名成功而关联更新失败，保留现有标签和新路径，明确提示并将旧、新路径交给可重试的恢复流程，禁止用静默反向重命名掩盖失配。
4. **范围与验收。** 允许修改阶段 1 的事务、查询、Store 和成果中心，另加 `fileEntryActions.ts` 及最小必要的改名桥接。验收跨分页、混合版本、同名不同目录、多来源覆盖、并发删除或修改、故障回滚、重复提交、改名失败和部分失败可恢复。验证未保存标签内容不变，现有最近文件、收藏和授权迁移照常工作。用临时 Windows 文件实测资源管理器改名后批量恢复、观墨内改名以及失败后重试。
5. **检查。** 阶段 1 最小受影响用例，新增同旧路径 SQL 查询、原子提交和改名定向用例。运行 `npm run test:file-access`、`npm run typecheck`、定向 ESLint、`npm run test:smoke`、`git diff --check`。执行相关 Rust 测试过滤项。若复用阶段 1 备份证据，记录备份边界是否变化。

### 阶段 3｜重新定位工作区根目录

1. **保留工作区身份。** 在旧根不可用时增加「选择新位置」，经原生目录选择器登记新根授权。核对旧根与新根，检查重复或重叠工作区规则。让 `appStore` 的专用动作在确认后更新原 root ID 对应的路径。刷新该根文件树及搜索投影，不自动删除旧文件或移除其他工作区。先用知识图确认 root ID、路径型作用域、索引、会话恢复和可取消请求的依赖。需要额外迁移的状态按契约明示，防止把会话、RAG 或记忆作用域悄悄指向另一目录。
2. **在已授权根内核对候选。** 从持久化旧路径按路径段计算相对路径，拼接新根，检查规范化后仍位于新根。Windows 下覆盖大小写、盘符、UNC、链接和重解析点。匹配失败、同名冲突、内容版本变化和子目录结构变动分开报告。文件候选沿用阶段 1/2 的内容核验。子目录布局改变的条目回到单文件流程。
3. **显示与提交。** 预览「可恢复、需核对、缺失」及影响面，再确认替换工作区与选中成果。工作区状态和 SQLite 分属持久化边界，定义明确的写入顺序、失败状态与重试方式。例如工作区已换根而成果事务失败时，提示可从该新根重试关联。不得宣称跨存储原子性。旧 Tab、阅读位置、最近文件和文件收藏优先只对已核实的旧到新路径做安全迁移，遇到脏标签时保留草稿并提示冲突。索引刷新沿用显式能力和现有授权，禁止因此重建全部索引或改写历史来源。
4. **范围与验收。** `WorkspaceRoots.tsx`、`useWorkspaceFileTree.ts`、`appStore.ts`、`workspaceIdentity.ts`、原生授权与已验证的阶段 2 入口。验收根改名、跨盘/换机、内部结构保留、部分缺失、同名错误根、根穿越、取消、快速切换和重启恢复。旧根下的无关记录、其他根和未保存草稿可核对。
5. **检查。** `npx vitest run tests/workspace/multiRootWorkspace.test.tsx --maxWorkers=1`、工作区迁移与事务定向用例、`npm run test:file-access`、`npm run typecheck`、定向 ESLint、`npm run test:smoke`、`git diff --check`。Windows 桌面覆盖权限恢复、旧根换盘符、关联回滚和隔离数据重启。

### 阶段 4｜已授权范围内自动推荐外部改名候选

1. **先测匹配收益。** 用外部单文件改名、父目录改名、移出授权范围、拷贝同内容、同名不同内容、删除后路径被复用等临时样本，比较已可信的重命名记录或内容版本能够减少多少手动选择。缺少可靠旧版本或事件时保留手动入口。
2. **最小触发和范围。** 优先在用户点击失效来源或手动刷新工作区时，在已授权工作区内查候选。对发现范围、读取数量和时间设置预算，可取消，忽略失效结果。Windows 文件事件、文件 ID 或新指纹字段只有实测表明确有收益时再立项；首选复用现有授权、搜索与版本能力。范围外仍使用原生选择器。
3. **只给建议。** 有强证据时显示候选、路径及核验依据，允许一键进入已有确认页。只有文件名、相似标题或旧路径消失时，不能预选并写入。多候选、过期候选或内容变化回到手动核对。后台监听和自动写入单独决策。
4. **范围与验收。** 成果中心、已授权工作区候选查询及阶段 1–3 入口。验收推荐结果可解释、错候选零自动写入、取消后无迟到结果、无越权读取、手动流程可回退。记录同机前后扫描时间和候选准确率，先采基线再定继续投入的阈值。
5. **检查。** 候选排序、限量、取消和权限的定向 Vitest/Rust 用例，`npm run test:file-access`、`npm run typecheck`、定向 ESLint、`git diff --check`。按改动风险运行 Smoke，并在 Windows 桌面用同一批匿名样本复验。涉及项目首屏敏感链路时按仓库基线和冷启动门禁走验收。

## 阶段 1 实施与验收记录

### 允许修改

- `src/components/reading-artifacts/ReadingArtifactCenter.tsx` 及必要的核对弹窗，`src/components/ai/AiPanel.tsx` 仅来源跳转相关段落。
- `src/services/readingMarks.ts`、`src/services/readingMarkNavigation.ts`、`src/services/readingArtifactCenter.ts`、`src/services/database/{readingArtifacts,readingArtifactCenter,persistence}.ts`、`src/services/agent/artifactCommands.ts`。备份解码只有确认新关联在往返中丢失时才窄幅修改。
- `src/stores/{readingMarksStore,readingArtifactsStore}.ts`，文件访问桥接 `src/hooks/useTauri.ts`、`src/services/markdownFileOpenPolicy.ts`，Rust `src-tauri/src/{lib,database_transactions}.rs`，及直接相关测试和本文件。复用已有预览模型；若定位正确性必须触及共享预览，先做项目基线和最小影响分析。

### 已确定跨层契约

- 核对先读取成果完整 SQLite 行快照，以及已授权候选的规范化路径、UTF-8 正文和 SHA-256；输入包含成果 ID、旧路径、所选行范围。
- 提交携带完整旧行快照、旧来源身份、候选原路径与规范化路径、内容哈希、核验锚点及 AI 有效投影。Rust 在同一 SQLite 事务中复核整行、旧来源、授权路径、正文版本及锚点边界；新加只读文件句柄在提交结束前保持 Windows 禁写/禁重命名。失败返回可见错误，不改变原成果。
- AI `structured_content.sourceRelinkProjection` 保存有效主来源、完整/引用来源和位置证据；原始来源列、references、originalSelections、sourceCandidates 和引用 ID 保留。SQL 分组、文档筛选和计数读取有效投影，旧成果沿用兼容读取。
- 严格引文定位不信旧偏移、标题或首个命中；无唯一引文或唯一上下文时拒绝。AI 旧标题只有配合唯一块指纹才能采用。

### 实施任务

1. 用匿名夹具复现两类成果在外部移动后无法返回，并逐一核实 AI 主来源、普通引用和原始选区补出来的来源是否走同一有效投影。读实际代码后写清接口契约，至少包含成果 ID、所选旧来源身份、候选规范化路径和内容版本、经核验的位置及对应提交失败状态。
2. 系统选择器选一个 `.md` 后只读核对，不打开或改写 Tab。显示旧路径、候选文件、原引文和相邻上下文，分别显示文件可用和位置核验结果。选择回原路径可恢复授权，无需改写成果。目标若有未保存草稿，明确提示先处理草稿或重新基于可验证版本核对。
3. 批注和高亮在全文模型中以唯一可见引文或引文加上下文消歧，重建块范围和 UTF-16 坐标。AI 只使用可靠版本证据加有效范围，或可唯一定位的真实选区、引文和块指纹。索引旧哈希、标题、首个命中、旧偏移/行号和同名不能独立决定写入。验证已重关联成果后来再次失配时仍可见，既不高亮错误文字也不伪装精确跳转。
4. 确认时通过 Rust 对已授权候选复核规范化路径、文件类型和实际内容版本；重读数据库校验旧关联状态。成果级条件写入不能只靠 `updated_at`。批注保持 ID 更新路径和锚点。AI 优先在已有结构化 JSON 中存可选的有效关联，保留原始消息来源、引文、选区和 `[S#]` 顺序；同一有效来源投影用于查看原文、分组、按文档筛选、SQL 分页前计数以及相关查询。防止旧来源由读取合并逻辑重新进入有效跳转。备份继续保存可选数据，跨机恢复后重新授权。
5. 提交后通过 Store action 刷新旧、新文档的标记投影、成果分页和可用性状态，防止迟到旧查询覆盖提交结果。未确认、确认前内容变化、数据库未就绪、选错文件和取消均保留原成果，写失败时可重试。完成下列验证并更新状态。

### 验收标准

- [x] Windows 真实 Tauri 中，临时文件外部改名后能从成果卡片恢复；批注定位到正确选区，AI 只更新选中来源经核验的位置，其他本地、Web 和记忆来源保持可用或原展示。
- [x] 原样移动、前方插入、段落移动、重复标题和引文、引文删除、仅剩行号、跨块、CRLF、emoji 均有预期结果。错文件、歧义和旧坐标校验失败时不跳错或标错。
- [x] 取消选择、取消确认、换候选、并发编辑或删除成果、候选内容在确认前变化、目标有草稿、确认重复提交和读取失败均符合原子或拒绝语义。原文件和草稿未改，成果数量、ID、收藏和分类可核对。
- [x] 重启后可打开新路径并定位。旧备份能恢复，新备份能往返，越权路径被拒绝，恢复路径不会自动扩权。文档分组、局部位置、总数、筛选和分页与持久化结果一致。

### 检查命令

```powershell
npx vitest run tests/services/readingMarks.test.ts tests/services/readingMarkNavigation.test.ts tests/services/readingMarksStore.test.ts tests/agent/readingArtifacts.test.ts tests/agent/readingArtifactsBackup.test.ts tests/agent/ReadingArtifactCenter.test.tsx --maxWorkers=1
npx vitest run tests/database/databaseMigrations.test.ts tests/database/transactionBridge.test.ts --maxWorkers=1
npm run test:runtime-schemas
npm run test:file-access
npm run typecheck
npm run test:smoke
git diff --check
```

执行变更文件的定向 ESLint。Rust 使用 `cargo test --manifest-path src-tauri/Cargo.toml --lib <实际新增事务用例的过滤名>`，实施时记录确切命令，不运行全套 Rust 回归。如直接影响分页或预览高亮，补 `ReadingArtifactCenter.pagination.test.tsx` 或 `MarkdownPreview.readingMarksUi.test.tsx`。Windows 优先用 WebView2 调试通道测真实 IPC，再补系统文件选择器和视觉跳转验收。缺少运行证据记为 NOT TESTED。

### 禁止事项

- 本阶段不提前增加批量、工作区替换、后台监听、自动重关联或全盘查找。
- 不放宽文件 scope，不读取真实用户数据库做验证，不通过补写原文或重建成果解决锚点兼容。
- 不把临时夹具、模拟宿主或远程模型结果替代 Windows 原生文件和 SQLite 验收。

## 待验证事项与交接

### 2026-11-17 阶段三继续记录

- **目标与顺序：** 先关闭阶段 3 剩余的 Windows 桌面验收，再进入阶段 4。用户已移除 `staged-task-handoff`，直接读取本文件，不要调用该技能；不要启用 Trellis。
- **阶段 3 实现：** `appStore.ts` 新增保留 root ID 的比较替换和可选的 `workspaceRelinkRecovery` 持久化记录，防重叠并支持失败后继续恢复；`useWorkspaceFileTree.ts` 与 `WorkspaceRoots.tsx` 隔离旧路径迟到树结果。错误工作区可选择新目录，预览文件并勾选，根替换后调用 `commit_workspace_relink`，由 Rust 持有同一 SQLite 事务和每个候选的文件句柄；失败时根已切换，保留旧/新路径以重试。项目记忆、历史会话和索引不自动改写作用域；脏候选 Tab 拒绝提交。跨文件同一 AI 成果在 `commitWorkspaceRelink` 内重新累计投影，按原始快照并发校验。
- **安全边界：** `workspaceRelativePath` 按路径段过滤旧根；`inspect_workspace_relink_candidate` 和 `commit_workspace_relink` 从已选择且登记的根解析相对路径，检查父目录穿越、实际路径及链接/Windows 重解析点，沿用受限读取、SHA-256 和文件锁。仍须针对链接替换竞态、混合路径大小写/UNC、同一 AI 跨文件选择及事务中途失败做定向审查和测试。不要用其他已授权根或仅文件名作为新根候选证明。
- **已执行证据：** 隔离 Tauri 实例仍在 `D:/temp/guanmo-relink-stage3-20261117`，独立应用标识 `com.guanmo.relink.stage3`、WebView2 端口 9336、匿名 SQLite；确认端口实际属于该隔离实例，未操作 `D:/观墨/guanmo.exe`。本次向隔离实例写入匿名恢复状态并重启 WebView，验证“继续恢复”入口可见且能重新核对；样本没有关联行，因此未验证有成果时的桌面失败重试。原真实桌面两文件迁移、事务拒绝内容变化、越界路径和 junction 拒绝证据继续适用。
- **本次新增与验证：** `run_workspace_relink_transaction` 保留候选句柄至事务返回，新增临时 SQLite 用例验证第二个候选中途失败回滚整批、同一 AI 成果跨两文件更新；UI 用例验证提交失败后恢复记录保留，关闭后重新进入、复核并重试成功。Vitest 4 文件 38 项、文件授权检查、类型检查、定向 ESLint、Core Smoke 10 项、Rust 两项事务测试、一项路径安全测试、Rust 格式检查和 `git diff --check` 均 PASS。
- **阶段 3 剩余验收：** computer-use 控件在隔离桌面返回的截图与目标窗口不符，且 AX 点击报 `coordinate input geometry is unavailable`；因此没有操作原生目录选择器。跨盘符新根选择、重解析点替换竞态、混合大小写/UNC 的真实 Windows 端到端以及有成果数据的“失败—重启—重试”标为 `NOT TESTED`。下次优先在可用的 WebView2/原生选择器自动化通道用临时目录完成这些项；不得借助其他已授权根绕过选择器，也不要读取正式用户数据库。
- **阶段 4 明确下一步：** 先用匿名样本测单文件改名、父目录改名、同内容副本、同名异内容、移出授权范围及路径复用的收益和耗时，再决定是否保留当前基于已核验 SHA-256 的搜索方案。原生命令 `search_relink_candidates` / `cancel_relink_search` 使用独立取消令牌并与普通工作区搜索共用扫描锁；复查全局扫描上限、10 条截断提示、超时/取消、并发搜索互不取消，以及旧 AI 哈希可信度。仅给建议，点击后走现有逐条核对并由用户确认；无可信版本时保留手动入口。前端桥接、候选展示与防迟到处理、定向测试及 Windows 原生实测均尚未完成。
- **工作区与现场：** 阶段 2/3/4 既有改动和用户未跟踪文件均保留；本次只增量修改 `src-tauri/src/database_transactions.rs`、`tests/workspace/workspaceRootsUi.test.tsx`、本计划。`src/components/ai/AiPanel.tsx`、`src/components/ai/PromptComposer.tsx`、`src/services/previewHighlight.ts`、`tests/agent/aiPanelInteractions.test.tsx`、`AI_IMPLEMENTATION_PLAN.read-context-file.md` 和 `tests/services/fileEntryRelink.test.ts` 等原有改动不得覆盖或夹带。所有修改仍未提交。隔离实例进程仍可能运行于 `D:/temp/guanmo-relink-stage3-20261117`；正式实例 `D:/观墨/guanmo.exe` 禁止操作。
- **后续门禁：** 跨盘符、竞态和有成果的重启重试通过隔离 Windows Tauri 验收后，才把阶段 3 标为完成并进入阶段 4。阶段 4 按其范围执行；阶段 1 备份证据仅在备份格式和写入边界未变化时复用。HIGH / L3；用户未明确要求时不要自动调用模型 Review、提交或推送。

### 2026-11-17 阶段三/四续验记录（中间状态，后续终验记录已更新）

- **阶段 3 新证据：** 隔离 Tauri 窗口中已通过原生目录选择器选取跨盘符 C 盘测试根目录，并看到两份匿名 Markdown 文件。根目录重启持久化、关联成果存在时提交失败后的重启恢复/重试、混合大小写与 UNC 实际端到端、重解析点替换竞态仍未验收。
- **阶段 4 实现与代码门禁：** 已接入基于可信正文 SHA-256 的授权根候选扫描、20 秒超时、最多 10 条结果及截断提示、按 request ID 独立取消；前端保留手动入口，候选需重新核验后才能进入既有逐条确认流程。新增定向 Rust 用例覆盖改名/父目录移动、同内容副本歧义、同名异内容与路径复用、越权范围、Markdown 格式分隔、截断和并发取消。匿名样本 260 个 Markdown 文件、约 0.82 MiB，5 轮对照中旧引用子串扫描中位数 53 ms 且漏报，新哈希扫描中位数 68 ms 并找到 3 个候选（含同内容副本）。`workspace_search` Rust 测试 5 项、定向前端测试 32 项、`npm run typecheck`、`npm run test:file-access`、改动文件 ESLint、Rust 格式检查均 PASS。
- **阶段 4 桌面验收状态：** 在本中间记录时点为 NOT TESTED。隔离窗口当时显示未能确认为本次夹具的文档内容，故停止进一步 UI/迁移操作；后续阶段 4 桌面验证见下方终验补记。正式桌面实例始终未操作。
- **下一步门禁：** 在本中间记录时点，阶段 3 和阶段 4 的真实 Windows 桌面验收均未全部完成；后续终验结果见下方补记。计划与实现相关 diff 执行 `git diff --check`，未提交或推送。

### 2026-11-17 阶段三/四 Windows 桌面验收补记

- **隔离边界：** 使用应用标识 `com.guanmo.relink.audit.20261117`、WebView2 调试端口 9347 和 `D:/temp/guanmo-relink-audit-20261117` 下的匿名测试目录、profile 与 SQLite。启动前确认新实例工作区为空；全程未操作 `D:/观墨/guanmo.exe`。
- **阶段 3 失败恢复闭环：** 原生目录选择器将含批注和 AI 来源的工作区从 `relocated` 指向 `final`。预览后改写匿名候选文件，确认提交被拒绝并提示“候选文件已变化，请重新核对”；根已切换且继续恢复标记保留。恢复原始测试字节并重启应用后，工作区及恢复入口仍在，候选可重新核验。恢复面板默认不勾选文件；人工勾选 `one.md` 后重试成功。SQLite 查询确认批注路径和 AI `sourceRelinkProjection` 指向 `final/one.md`，恢复标记清空。该闭环为真实 Windows Tauri 操作，覆盖内容竞态拒绝和重启后人工恢复。
- **阶段 4 桌面闭环：** 隔离桌面实际搜索到改名后的 `one.md`，展示旧引文与候选核验结果，人工确认后成果卡片恢复“查看原文”；SQLite 有效来源投影指向新路径。既有匿名 UI 操作同时覆盖大小写不同的根路径展示与匹配。
- **当前未验收：** 重解析点在检查/提交之间被替换的 Windows 竞态，以及 UNC 根路径的实际端到端。不得把静态 junction 拒绝用例当成竞态验收，也不得因 UNC 未配置测试共享而报告通过。此两项保持 `NOT TESTED`；其余阶段 3/4 定向自动化和前述桌面链路已按本记录通过。

### 2026-11-17 阶段三/四终验补记

- **Windows 重解析点竞态：** 在隔离 Tauri 中让已授权根下的测试子目录与指向授权根外哨兵文件的 junction 反复切换 1,000 轮，同时通过真实 `inspect_workspace_relink_candidate` 命令并发执行 1,200 次检查。345 次只读到授权根内哨兵，855 次安全拒绝，0 次返回根外哨兵，0 次异常内容；切换器完成后 `sub` 恢复为普通目录。该项验证竞态下的拒绝/读取边界，不以静态 junction 用例替代。
- **UNC 根事务：** 使用原生目录选择器授权本机已有 `D$` 管理共享下的匿名夹具，没有新建共享或改变权限。真实 Tauri 服务从旧盘符根读取一条匿名批注，按 UNC 新根核对正文并提交；命令返回和隔离 SQLite 查询都确认 `document_path` 为 `\\localhost\D$\...\unc.md`，正文锚点匹配。此处覆盖 Windows UNC 路径与本机 SMB loopback，未覆盖另一台服务器上的网络故障或凭据环境。
- **遗留范围与数据边界：** 阶段 3/4 计划验收项均已通过。压力夹具、junction 及 UNC 标记仅留在 `D:/temp/guanmo-relink-audit-20261117` 隔离目录与隔离 SQLite；正式桌面实例和仓库用户文件未触碰。临时夹具未清理。

- 历史 AI 哈希是否对应实际正文版本，原始选区、真实引文和块指纹的覆盖率，需用匿名历史数据形态验证。先确认预期可恢复比例，再决定后续是否支持手动重选文本。
- AI 有效关联备份往返和 SQL 投影已有定向及隔离桌面证据；跨设备实机恢复和长文档实际桌面性能尚未验证。
- 下一会话可要求「读取 `READING_SOURCE_RELINK_IMPLEMENTATION_PLAN.md`，继续完成阶段 3 和阶段 4」。
- 建议验收模型为 L3。提示词为「使用 ai-code-review Skill 复核当前阶段 diff，按 AGENTS.md 与 Review Profile 检查未授权访问、错误锚点、事务回滚、备份和缓存一致性。复用已执行的门禁和实机证据。」

## 阶段历史

- 2026-11-17：阶段 2 完成。旧路径全量 SQLite 查询、单文件一次解析、多成果原子提交、勾选核对和应用内改名同步已接入。Windows 独立应用标识和匿名数据库中验证混合来源、界面选中子集、外部/应用内改名、候选变化拒绝、草稿保留及重试；前端定向回归、Core Smoke、文件授权、类型检查、定向 ESLint 和 Rust 定向测试通过。未改变备份格式；真实外部改名通过系统文件操作，应用内改名通过真实服务入口调用。

- 2026-11-15：阶段 1 验收完成。隔离 Windows Tauri 实测批注与 AI 来源重关联、候选变化拒绝、重启、高亮、收藏、其他来源保留及新旧备份；同机模拟未授权恢复路径被拒绝。多来源同路径同行范围碰撞时保守拒绝；跨设备实机及实际桌面性能未测。定向回归与 Core Smoke PASS，Rust 事务和文件锁 4 项 PASS。

- 2026-11-14：完成只读调查和阶段规划。阶段 1 未开始，未修改产品源码，未创建 Trellis 任务。保留既有 `AI_IMPLEMENTATION_PLAN.md`。后续只在阶段验收通过时记为已完成，并记录检查与遗留项。

- 2026-11-14：阶段 1 进行中。复核批注旧偏移回退及 AI 原始选区来源合并；既有三组测试 53 项通过，未实施功能，重关联复现及桌面验收待完成。

- 2026-11-14：新增批注重关联候选定位基础函数及定向测试；`npx vitest run tests/services/readingMarks.test.ts --maxWorkers=1` 和该文件定向 ESLint 均 PASS。功能未接入，阶段仍进行中。

- 2026-11-15：完成单条关联主链路及基础自动化；原生批注样本验证改名、插入、候选变化拒绝、高亮与收藏。补登记 Tauri ACL，采用独立应用标识隔离数据。用户按 Esc 停止电脑操作，AI 原生、重启及最新文件锁验收未完成。大样本合成索引对照：1 万块/5 千标记旧版中位数约 6.9 ms、新版约 78 ms，P90 分别约 9.0/79.5 ms；非冷启动指标，实际桌面性能仍未验证。

- 2026-11-15：最新 Rust `reading_relink` 4 项 PASS，覆盖 Windows 禁写/禁重命名锁、条件事务及新旧备份；Core Smoke 10 项 PASS，定向回归及类型检查 PASS。定向 ESLint 0 错误、1 项既有 `ReadingArtifactsPanel` 未使用警告。补充修复未选中 AI 主来源的坐标保留及块指纹更新，相关 5 项服务测试 PASS。真实桌面 AI 和重启仍未验收。

- 2026-11-15：用户允许恢复桌面验收；最新构建重启后读取批注的新路径、收藏和 CSS Highlight 实际文字均 PASS。当前系统锁屏，AI 选择器及备份验收待解锁；Rust 4 项含句柄路径核对 PASS。
