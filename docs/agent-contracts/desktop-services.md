# 桌面服务契约

涉及系统壳、应用更新检查、开发模式性能监测或桌面调试桥时，按需查阅相关章节。

## 桌面壳命令

- `src-tauri/permissions/main.toml` 显式列出已注册自定义 command；`build.rs` 的 AppManifest 读取该清单并启用应用 ACL。主 capability 仅匹配本地 `main` WebView，无窗口通配或 remote URL 授权；新增 command 必须同步权限清单，不能依赖默认允许。ACL 不替代 `FsAccessState`、凭据绑定、Origin 和后端参数校验，也不隔离同一主 WebView 内已经执行的恶意脚本。
- 插件只保留已使用的 dialog open/save/message/confirm、SQL、窗口操作和 shell open；`window.confirm` 由 dialog 插件转为原生 confirm，不能删除其权限。通知使用现有 Rust 命令，不开放未使用的前端通知插件命令。主窗口状态记忆使用 `tauri-plugin-window-state`（固定 2.4.x，2.5.x 要求升级 Tauri），只在 Rust 侧注册，仅恢复 `main` 的大小、位置和最大化状态，不恢复全屏、可见性和装饰，命令不授予前端；恢复发生在窗口显示之前，随后由 `src-tauri/src/window_state.rs` 用物理像素把未最大化的主窗口约束到所在显示器工作区。
- Desktop Release CSP 不开放前端供应商连接，仅保留 self/IPC；开发额外保留 localhost:1420/127.0.0.1:1420 的 HMR WebSocket。Tauri 自身给内联启动脚本注入 nonce/hash，保留现有启动时序及样式兼容。配置和 rustfmt 检查不替代新鲜桌面产物的 hash/IPC/资源实际验收。

- `reveal_file_in_folder(path: string): Result<void, string>`：校验路径已获 `FsAccessState` 授权且文件存在后，调用 Windows 资源管理器定位选中文件。

- 桌面主窗口正常关闭时，以有界回调通知 WebView 同步采集阅读位置；主线程不等待磁盘。以实际监听者回执区分保存成功、未接管和暂时采集失败；失败只短暂再试一次，完成或总时限到达后走原关闭流程，不新增前端权限，不保证操作系统强杀前的最后一次滚动。

## 应用更新检查

- 桌面版通过 GitHub Releases `latest` API 检查新版本，当前版本必须由 Tauri `getVersion()` 获取；不接入 Updater 插件，不自动启动安装。
- 启动检查使用 24 小时本地缓存并静默失败，手动检查必须绕过缓存与忽略版本。设置内允许用户主动下载受限更新：Rust 固定仓库、版本、渠道和资源路径，限制重定向与大小，并以构建时可信公钥验证签名及文件身份；缺少可信配置或未知渠道只能手动更新。不得接受前端指定任意 URL、文件路径或公钥。
- 安装必须经用户明确操作，先处理未保存文档并阻止活跃的聊天、回顾及其持久化；取消或保存失败不得退出。NSIS、MSI 只升级同渠道，便携版不执行安装器且不得覆盖同名文件，商店版走商店。仅可报告已启动安装器，不得宣称安装成功。真实 Windows 渠道升级及失败恢复须单独验收。
- 更新版本比较回归使用 `npm run test:update-version`，Toast 去重与暂停计时回归使用 `npm run test:toast`。

## 开发模式性能监测

- 生产资源保护使用只读 `get_system_memory_snapshot()`：返回 `availablePhysicalMb/totalPhysicalMb/availableCommitMb/commitLimitMb` 四个数值。Windows 通过 `K32GetPerformanceInfo` 获取系统提交额度与物理内存，不调用全进程性能扫描；真实首屏后才开始采样，5 秒周期由最后一个订阅者退出时清理。采样失败时可选预加载转为按需，不影响用户主动打开功能。
- `estimate_rag_index_memory()` 只读应用内部 SQLite，返回与 Rust 初始化准入共用的 MiB 预算；无前端路径参数，不读取到 WebView 的用户正文或向量，不替代开始前及构建期间的系统余量检查。
- 可选 AI 面板、隐藏模式及知识库预热共用现有闲时队列。任务开始前须满足系统余量、保留额度与任务预算；最低保留 512 MiB，压力状态在余量恢复到 768 MiB 后解除。预算是保守准入估计，不保证峰值上界。压力或采样未知时只释放无草稿的隐藏视图，不改变配置、可见视图、文档内容和阅读位置。

- 性能监测仅在 Vite 开发模式启用；生产构建不得安装 Timer、RAF、事件监听、Observer 或 Object URL 追踪包装。
- Windows 进程指标统一由 Rust `get_perf_snapshot` 返回，包含 Rust 主进程与每个 WebView2 后代进程的私有内存、CPU、线程和 Handle 明细。
- 默认每 5 秒采样；250/500/1000ms 高精度模式最多运行 60 秒。历史使用容量 300 的环形缓冲区，禁止把完整历史数组放入 React state。
- 报告 schema 当前为 v2；导出保留 v1 内存与 JS Heap 字段别名，读取旧报告时通过 `migratePerfReport` 迁移。
- 报告不得包含完整文件路径、文档/对话内容、凭据或用户名。
- 前端专项回归位于 `tests/performance/`；桌面面板构建验证使用 `npm run build:desktop`。

## Windows 开发调试桥

- 开发任务需要在真实 Windows Tauri 实例复现、回归或验收，且场景能用匿名测试数据表达时，优先用 Debug Bridge 验证文档编辑、模式切换与落盘，AI 发送、取消、选区和当前已授权文档附件，以及阅读标记、AI 成果和来源定位。打开指定夹具、历史恢复和持久化按实际桌面入口及运行状态取证。
- 用 `npm run --silent debug:bridge` 启动。收到 JSONL `ready` 后，只向本次会话发送白名单命令，使用唯一 `requestId`，按命令回执和最终业务状态判断结果。写入超时或断线时先核实状态，再决定是否以新请求重试。结束后发送 `bridge.close`，等待应用正常退出的回执。退出失败时回执为 `graceful_close_failed`，运行器随后清理进程。
- 调试实例默认选择 DeepSeek 预设。首次在实例设置中手动输入专用测试 Key，保存后向运行器发送 `{"requestId":"save-test-key","name":"credential.saveDeepSeek"}`；成功后后续实例自动导入该连接的 DPAPI 密文。`ready.deepseekConfigured` 表示当前实例是否已配置。仅保存指定连接，不复制正式实例配置；密钥不进入命令参数、日志或聊天。更换 Key 时在测试实例设置中更新，再重新发送保存命令。密文与每次实例的独立配置均属于敏感本机数据，Windows 同一用户账户下的进程仍可能使用该凭据。
- 只连接 CLI 启动的本机回环 WebView2。应用配置和 SQLite 使用独立调试应用标识，WebView2 profile 与夹具按次隔离。仅使用匿名夹具和专用测试配置，禁止连接正式实例、访问真实用户数据或绕过文件与模型授权。删除操作仅限本会话创建的测试记录。
- 选择操作方式先看验收目标：准备数据、执行已有业务流程或读取业务状态时优先使用专用命令；需要验证按钮、菜单等真实 WebView 交互，或专用命令不覆盖时使用 `ui.click`；需要查看界面或留证时使用 `ui.screenshot`。原生窗口、原生选择器和跨窗口交互仍使用对应桌面 UI 验收。专用命令成功不能证明控件可点击；点击回执只表示输入已发送，须另行检查界面或业务结果。
- `ui.screenshot` 无参数，返回本次临时目录中的 PNG 路径及像素尺寸；只截取 WebView 内容，可能包含当前显示的内容，按匿名测试证据处理。`ui.click` 接受 `{ "selector": "CSS 选择器" }`，只对唯一匹配、可见、未禁用且点击点未被遮挡的元素发送左键输入；不自动滚动，不支持任意坐标。错误、超时或断线后先核对实际状态，避免重复触发。不得通过点击绕过上述授权或本会话测试记录限制；独立调试 SQLite 和配置跨会话保留，不能假定每次为空。
- 验收涉及界面可见变化时，按需使用匿名夹具截图，并在验收汇报中附图或提供截图路径，说明对应场景和观察结果；需要比较变化时可保留操作前后截图。截图仅作为视觉辅助证据，不能代替业务回执、实际数据检查或原生交互验收。截图位于临时目录，可能被清理；需要长期保存时另行指定留存位置。
- 真实鼠标选区、原生选择器、拖放、焦点、快捷键和视觉效果走对应桌面 UI 验收。正式包启动及首屏性能使用 Release 产物取证。记录实际验证的路径，并区分模拟模型与真实模型结果。

## 生产诊断日志

- 普通桌面 Release 将既有启动点位在首屏稳定后一次性写入诊断日志，保留进程、Tauri、WebView、真实编辑/预览表面、数据库和 `app-ready` 的独立语义；未出现的点位明确记录为缺失。
- Rust 独占写入应用日志目录，前端只上报固定事件码、受限状态、耗时、数量及白名单内的 Agent 工具名；禁止原始错误、堆栈、路径、SQL、URL、请求/响应、Markdown、Prompt、AI 回复、RAG chunk 和批注正文进入日志。
- JSONL 单文件上限 2 MiB，最多 5 份，写入和导出时清理超过 7 天的诊断文件。详细模式默认关闭，只额外采集慢路径；设置页可以导出包含 summary、environment、performance/startup 和 events 的 ZIP。清除操作只处理 `diagnostics-0.jsonl` 至 `diagnostics-4.jsonl`。
- 开发模式 `PerfMonitorPanel` 与 Agent Trace 仍按原有 DEV 开关运行；生产诊断不启用其 Timer、RAF 或 Observer 采样器。
