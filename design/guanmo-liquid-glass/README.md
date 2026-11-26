# 观墨图标 · Liquid Glass

原版基准保存在 `original.png`，用于生成对比图。选用的候选一号对应 C 档前页透光度 62。其 2048px PNG 已作为应用母版同步到 `src-tauri/icons/newicon.png`。画布保留原版 1024 × 1024 坐标、透明边距、奶油底板和暖棕书本。分层 SVG 重新描摹了轮廓和衬线 `md` 字形，不依赖字体。原图的栅格细纹收敛为平滑矢量色阶。

## 结构修复

| 部位 | 调整 |
| --- | --- |
| 封面 | 在上沿中心顺着书脊下凹，避免封面从两页之间冒出尖角。 |
| 底板 | 上方用略深的暖米色，向下回到奶油色，提高桌面小图标的书页上缘对比。 |
| 书页与书脊 | 左右前页下各添一张过渡色书页，外缘向页堆展开，下缘沿同一书脊收束。接触阴影裁在承接阴影的纸面上。 |
| 书签 | 保留居中的燕尾。固定端压在页堆下方，露出段沿书脊自然下垂。 |
| 右上折角 | 移除折线外侧的白纸三角，暖棕翻面构成前页轮廓。翻面下缘保留纸张卷曲和接触阴影。 |

## 材质方案

| 方案 | 最上层书页 | 书签 |
| --- | --- | --- |
| A · 克制 | 奶油白低透光，边缘亮度轻抬 | 暖棕低透光，燕尾带细微亮边 |
| B · 均衡 | 页堆交叠边缘微透 | 下缘泛暖光，根部带轻折射 |
| C · 增强 | 前页提高透光度，下层纸色与页肩轮廓隐约可见 | 下方暖色透光与燕尾边缘更明显 |

左右最上层纸页合用一个光学表面，书脊保留独立的纸面明暗。书签使用独立参数，折角的暖棕翻面以哑光纸面呈现。三档共享修订后的页堆和折角，阴影层保留原版插画的投影关系。玻璃折射与高光由 Liquid Composer 的 WebGL2 渲染。

## 产物与复现

- `guanmo-base.svg` 是带命名图层的基础矢量图标。`layers/` 内有 14 张独立 SVG，按编号从底到顶叠放。编辑轮廓后，可同步调整对应的投影路径和裁剪区域。
- `materials.json` 保存三档参数。调整 `translucency`、`refraction`、`height` 可改变透光、光线偏折与折射边缘深度。`light`、`top`、`bottom` 和 `dark` 控制亮边和暗边。
- 定稿预览见 `previews/original-vs-enhanced.png` 和 `previews/fold-detail.png`。
- 运行下方命令后，`png/` 会生成 A、B、C 与结构版的 2048 × 2048 透明 PNG，`previews/` 会生成总对比图和 16/32/48/64/128/256px 对比及单张预览。

应用的桌面及移动端资源由同一母版生成。在仓库根目录使用 `npm run tauri -- icon src-tauri/icons/newicon.png --ios-color '#fbeedf'` 可复现 Tauri 资源。网页 favicon 使用生成的 32px PNG，设置页图标从母版直接缩放至 80px。

在此目录以 PowerShell 运行。Node 需 22.12+，预览脚本依赖 Python、Pillow 和微软雅黑。将 Liquid Composer 安装到系统临时目录即可复现。

```powershell
$tool = Join-Path ([IO.Path]::GetTempPath()) 'guanmo-liquid-composer'
npm install --prefix $tool liquid-composer@2.1.0
$composer = Join-Path $tool 'node_modules/liquid-composer'
node render.mjs --composer $composer
python previews.py
```

默认使用系统 Chrome 与 SwiftShader。使用现有的 Chrome for Testing 或 Playwright Chromium 时，传 `--chrome <chrome.exe 的绝对路径>`，可以追加 `--gpu` 使用硬件加速。可用 `--size 1024 B` 单独复渲 B 的预览，或用 `node render.mjs svg` 重组基础 SVG。脚本走 Liquid Composer CLI 的配方校验和同一套本地浏览器 API，导出采用 `bare` 模式以保留观墨自身底板。最终高分辨率产物在 Windows 上使用 Chromium、ANGLE D3D11 和 Intel Iris Xe 渲染，并逐图检查。16/32px 可辨开卷轮廓，微小的 `md` 字样随原版比例自然弱化。

A/B/C 与基础版的 Alpha 通道逐像素一致。以基础版作对照，最上层书页和书签的像素差异均由 A 到 C 递增。

## 参考资料

- iOS 18 的主页图标作为光学升级前的参考。iOS 26 的 Messages、Podcasts 与 Photos 展示如何保留识别轮廓，用叠层和透光建立深度。[iOS 18 主屏幕](https://www.apple.com/newsroom/2024/06/ios-18-makes-iphone-more-personal-capable-and-intelligent-than-ever/) · [WWDC25 图标设计](https://developer.apple.com/videos/play/wwdc2025/220/)
- iOS 27 的 Photos 对比展示了更清楚的边缘和交叠折射。观墨沿用较低透光、定向高光和关键叠层局部折射的做法。[Apple Icon Composer](https://developer.apple.com/icon-composer/) · [WWDC26 图标实验室](https://developer.apple.com/videos/play/wwdc2026/8012/?time=1427) · [Apple 图标指南](https://developer.apple.com/design/human-interface-guidelines/app-icons)
- 采用本地自动化，Liquid Composer CLI 与本地 MCP 都能渲染，远程 MCP 提供配方校验及打开链接。Apple Icon Composer 需要 macOS，Apple 原生渲染与设备效果为 NOT TESTED。[Liquid Composer 文档](https://github.com/frontedu/liquid-composer) · [上游 Skill](https://github.com/frontedu/liquid-composer/blob/main/skills/liquid-composer/SKILL.md)
