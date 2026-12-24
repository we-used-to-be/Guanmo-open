# 发布流程

本文件是项目代理共用的发布流程详细参考。所有推送、tag 和 Release 操作必须先遵守 `AGENTS.md` 与 `docs/push-safety.md` 的校验和二次确认，本文中的命令示例不构成执行授权。

## 1. 发布前准备

### 1.1 统一更新版本号

确保以下所有文件中的版本号一致，统一修改为新版本号 `X.Y.Z`：

| 文件 | 字段/位置 |
|------|----------|
| `package.json` | `version` |
| `src-tauri/tauri.conf.json` | `version` |
| `README.md` | 徽章/版本引用（如有） |
| `CHANGELOG.md` | 新版本标题 |

同步更新 npm 根包锁定信息、Cargo.toml 及 Cargo.lock 中 guanmo 自身版本。仅改应用版本号时，按[发布预检第 5.5 节](release-preflight.md)复用已有本地验收。CI 在创建 Release 前校验最终产物版本。

### 1.2 安全检查：审计最近一个 tag 之后的全部 commit

```bash
git log $(git describe --tags --abbrev=0)..HEAD --oneline
```

逐条检查每个 commit：
- **敏感信息泄漏**：token、key、secret、password、内网地址、内部 IP、数据库连接串
- **开源安全合规**：是否违反开源许可证、是否包含未授权的第三方私有代码
- 如发现问题，**必须先修复再继续发布流程**

### 1.3 生成 Release Notes

基于最近一个 tag 之后的所有 commit，按以下分类整理：

| 分类 | 前缀/关键词 | 说明 |
|------|------------|------|
| 🆕 新功能 | `feat:` / `新增` / `添加` | 新增的功能特性 |
| 🐛 修复 | `fix:` / `修复` / `修正` | Bug 修复 |
| 🔄 重构 | `refactor:` / `重构` | 代码重构，无功能变化 |
| ⚡ 优化 | `perf:` / `优化` / `改进` | 性能优化或体验改进 |
| 🔧 构建 | `build:` / `chore:` / `构建` / `依赖` | 构建系统、依赖、CI 变更 |

生成格式：

```markdown
## 🆕 新功能
- xxx

## 🐛 修复
- xxx

## 🔄 重构
- xxx

## ⚡ 优化
- xxx

## 🔧 构建
- xxx
```

## 2. 执行发布

### 2.1 提交版本号变更

```bash
git add package.json src-tauri/tauri.conf.json README.md CHANGELOG.md
git commit -m "chore: 发布 vX.Y.Z"
```

### 2.2 创建并推送 tag

```bash
git tag vX.Y.Z
git push origin main
git push origin vX.Y.Z
```

> Tag 推送后，GitHub Actions（`.github/workflows/release.yml`）会自动触发 Tauri 构建，产出 Windows 安装包并发布 GitHub Release。

### 2.3 将 Release Notes 写入 GitHub Release 描述

在 GitHub Release 页面（或通过 `gh release edit vX.Y.Z --notes "..."`），将 Release Notes 填入发布描述。

## 3. 发布后验证

- [ ] GitHub Actions 构建通过（无报错）
- [ ] Release 页面包含正确的安装包附件（`.msi` / `.exe`）
- [ ] Release 描述包含完整的 release notes
- [ ] `git tag` 可看到新版本 tag

## 4. 最终输出

```
✅ 发布完成
- 新版本号：vX.Y.Z
- Release Notes：（摘要或完整内容）
- 发布状态：构建成功 / 待确认
- GitHub Release URL：https://github.com/we-used-to-be/Guanmo-open/releases/tag/vX.Y.Z
```

## 5. Windows 应用内更新（仅适用于含更新器的新版本）

首次交付是过渡版：旧版仍按原方式安装一次。以后更新**需以当前安装渠道构建**，不改变安装范围、产品标识或升级代码。GitHub 的 NSIS、MSI、便携 ZIP 由三个干净的 runner 分别产生；便携版只提供 ZIP，不运行安装器。商店要用**独立的商店构建**（`GUANMO_UPDATE_CHANNEL=store`），不要向 Partner Center 提交带 GitHub 安装渠道标记的同一份 EXE/MSI。未指定渠道的自行构建不启用自动安装。

### 一次性配置（仓库所有者本人完成）

1. 在可信电脑运行锁文件所用的 `npx tauri signer generate -w <仓库外的安全目录>/guanmo.key`，设置强密码，离线备份密钥对及密码。不要将私钥或密码发给代理、写在命令行历史、工单或 Git 中。
2. GitHub → Settings → Secrets and variables → Actions：创建两个 **Secrets**：`TAURI_SIGNING_PRIVATE_KEY`（生成的私钥文件内容）、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`（密码）；创建一个 **Variable**：`GUANMO_UPDATE_PUBKEY`（.pub 文件中的整行 Tauri 公钥，非路径、非源码里的示例）。发版时不要变更该公钥。普通 PR 构建和回归测试不需要生产密钥。
3. 发布者应执行既有 tag/推送授权规则并保护 tag、审核签名工作流。若缺配置、版本不一致、密钥不匹配或附件/签名/清单校验失败，CI **不创建 Release**；不允许为了过门禁回退到未验签安装。在没有可用签名版本时，用户仍可自行访问发布页。
4. 更新签名用来确认所下载的包由观墨的更新密钥签发，**不是 Windows Authenticode 签名**，不能替代微软信誉、权限和 UAC 检查。生产密钥丢失或需要轮换时先暂停发布、单独设计迁移或让用户手工安装新信任根；不要直接换这个变量后继续声称旧版可自动更新。

### 稳定版发布与验收

- 只接受与 package.json 相符的 vX.Y.Z tag。Release 包包含三个包、对应的三个 .sig、以及 `update-nsis.json`、`update-msi.json`、`update-portable.json`。原安装器仅修改发布附件名，不改变产品标识、注册信息或安装逻辑。下载路径固定为官方仓库同一 tag；清单中是实际签名内容，不是签名文件的 URL。旧 Release 附件无须更名。
- CI 用 Tauri CLI 签署三个最终附件，独立的 minisign 校验器逐一验签并检查签名绑定的文件名（含版本和渠道），再生成清单；发布前再次核对全部 9 项。三个包有任何一项失败，都不公布不完整的新版。
- 测试：Linux 安装 minisign、运行 `npm ci` 后，执行 `GUANMO_REQUIRE_RELEASE_TEST=1 node --test scripts/signed-release.test.mjs`。这会在临时目录生成一次性测试密钥，验证真实签名、篡改、错渠、缺件和错误清单；不会写入生产配置。Windows 云构建、或上述签名回归，都不等于用户真实设备安装通过。
- 投产前分别用 Windows x64 上的 NSIS→NSIS、MSI→MSI、便携 ZIP 和商店版验收，覆盖未保存文档、重复打开设置、取消安装和权限提示；另测断网、缺签名、更改签名及全新版本启动。**不要将未实测的渠道写成已通过。**
