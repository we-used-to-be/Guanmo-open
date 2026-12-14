# 观墨 R12｜Windows 实机对照验收

只验收 R12：减少 Markdown 文本源码映射的重复扫描，并复用代码高亮元素来减少冗余 DOM。不含 R3、按需映射实验或大小上限调整。云端 Chromium 数据不代表 Windows WebView2。

## 1. 建立隔离对照

在观墨仓库的 PowerShell 执行。保留原工作区，不切换原分支、不 stash、reset、clean 或覆盖已有文件。命令失败就停；不自动合并或发布。

```powershell
$base = 'c694f4d03b69ec3a3fc5495385185d459a3a1d75'
$branch = 'dot/guanmo-long-preview-r12'
$lab = Join-Path $env:TEMP ('guanmo-r12-' + [guid]::NewGuid().ToString('N'))
git status --short
git fetch origin "refs/heads/$branch"
$candidate = git rev-parse --verify FETCH_HEAD
git diff --stat $base $candidate
git worktree add --detach "$lab\old" $base
git worktree add --detach "$lab\r12" $candidate
$lab; $candidate
```

除本文外，只应改动 `src/services/markdownPreviewModel.ts`、`src/services/previewHighlight.ts`、`tests/services/previewHighlight.test.ts`。同一机器、同一工具链和锁文件，分别构建桌面 Release。两个版本都使用隔离的 Windows 测试账号或具备等效数据隔离的测试环境，勿污染常用配置和真实文档。一次只开一版。允许复用依赖缓存，但不要混用两个版本产出的可执行文件或前端产物。

## 2. 生成匿名夹具

继续用上述 PowerShell。前两份接近 1.5 MiB，另有约 64 KiB 的单代码块和单表格；均为 UTF-8 无 BOM、LF。

```powershell
$u = [Text.UTF8Encoding]::new($false)
function Sample($name,$line,$bytes,$open,$close) {
  $a = "# Start`n`n" + $open
  $z = $close + "`n`n# Last stop`n`nUNIQUE-END`n"
  $n = [int][math]::Floor(($bytes-$u.GetByteCount($a+$z))/$u.GetByteCount($line))
  [IO.File]::WriteAllText((Join-Path $lab "$name.md"),$a+($line*$n)+$z,$u)
}
Sample 'normal' (('普通段落，测试连续阅读和换行。'*9)+"`n`n") 1572864 '' ''
Sample 'entity' (('text '*25)+'A &amp; B \*literal\*'+"`n`n") 1572864 '' ''
Sample 'fence' ('const item = {name: "sample", value: 123};'+"`n") 65536 ('```ts'+"`n") '```'
Sample 'table' ('| repeated | 0123456789 |'+"`n") 65536 "| name | value |`n| --- | --- |`n" ''
Get-ChildItem "$lab\*.md" | Select-Object Name,Length
```

## 3. 实测与回传

固定窗口尺寸、缩放、主题、WebView2 版本，每种样本每版至少测 3 次，交替先后顺序。每次用同内容的新路径副本，避免旧阅读位置或批注影响。先启动应用，待就绪后再从文件选择器打开；不要把应用冷启动混入打开耗时。优先用 WebView2 性能记录或录像核对真实首屏。

- **首屏和滚动**：记录打开到正文可读的耗时，不能以壳或骨架屏代替。连续下滚再折返、拖至中段及末尾，记录明显卡顿、空白、逆跳、位置漂移；有时间线时统计超 100 ms 停顿。
- **首次搜索**：新开副本查 `UNIQUE-END`，计时到唯一命中进入视口。实体样本另开副本首次查 `&`，对照命中数、首尾定位与高亮。不要拿缓存后的第二次搜索当首次。
- **批注和复制**：选普通段落、跨 `A & B *literal*` 的可见文本和代码中段，添加批注后切换编辑/预览并关闭重开同一文件。核对批注不偏移、不重复；复制可见选区和整段代码到纯文本，与旧版对照字符、换行、首尾是否完整。

回传旧版和 R12 的实际 SHA、Windows/WebView2 版本、每次测量值及异常复现步骤。报告中位数和最慢值，未测项明确标注，不用少量样本出 P95。出现内容错误、批注错位、可复现白屏或明显交互回退，暂停合入。只回传报告，不自动改代码、合并或发布。
