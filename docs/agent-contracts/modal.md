# 软件弹窗模板契约

本契约以设置主弹窗现行视觉为基准（`src/components/layout/AppLayout.tsx` 的 SettingsDialog），而“设置 → 快捷操作 → 新增操作”可复用通用内容布局。新增或调整软件自有弹窗时，必须优先复用这套结构和令牌，不得另起一套视觉方案。

## 结构

```tsx
<div className="gm-settings-mask gm-modal-scrim fixed inset-0 z-[1100] flex items-center justify-center p-4">
  <div className="gm-settings-modal gm-modal-panel w-full max-w-[560px]">
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="<unique-title-id>"
      className="max-h-[calc(100vh-32px)] overflow-y-auto"
    >
      <div className="flex items-center justify-between border-b border-gm-border-subtle pb-3">
        {/* 标题 + 关闭按钮 */}
      </div>
      <div className="space-y-4 py-4">
        {/* 表单或说明内容 */}
      </div>
      <div className="flex justify-end gap-2 border-t border-gm-border-subtle pt-3">
        {/* 操作按钮 */}
      </div>
    </div>
  </div>
</div>
```

## 视觉规则

- 遮罩必须使用 `gm-settings-mask`，保留主题遮罩色、桌面背景模糊和 Web 轻量策略；使用 `gm-modal-scrim` 与 `gm-modal-panel` 共享入退场。遮罩 250ms、面板 300ms（透明度与纵向位移）、退出 200ms，均使用 ease；避免缩放文字，遮罩独立淡入，入场结束去除 transform 以免影响 fixed 后代。
- 面板必须使用 `gm-settings-modal gm-modal-panel`。面板的圆角、边框、背景、文字色和阴影由 `global.css` 的主题令牌统一提供，不在弹窗组件中重复定义。
- 面板宽度默认 `max-w-[560px]`；内容较长时保留 `max-h-[calc(100vh-32px)] overflow-y-auto`，不得让弹窗超出视口。
- 标题栏使用 `border-b border-gm-border-subtle pb-3`；内容区使用 `space-y-4 py-4`；操作栏使用 `border-t border-gm-border-subtle pt-3` 和 `justify-end gap-2`。
- 关闭按钮使用文本按钮样式，必须有唯一的 `aria-label`；具有标题的弹窗通过 `aria-labelledby` 关联标题（或使用等价明确的 `aria-label`）。
- 不得使用 `animal-island-ui` 的 `Modal`，不得在面板上硬编码白色、米色、黑色背景或独立阴影。

## 操作规则

- 普通取消、关闭使用 `type="default"` 或文字按钮；提交、保存、导入等主要操作使用 `type="primary"`。
- 删除、覆盖等危险操作使用组件支持的危险样式（优先 `danger`，否则使用主题错误色文字按钮）。
- 保留遮罩点击关闭和显式关闭按钮；关闭统一使用共享 `useModalTransition` / `useModalFocus` 及 `is-closing` / `data-closing` 状态；退场视觉与真实业务取消分离，操作立即取消或停止，控件退场不可交互，保留遮罩，正确处理顶层 Escape、焦点归还、快速重开及 reduced-motion 即时卸载。原生 dialog 保留浏览器顶层和授权范围，不改年度报告及收据等专属叙事动效。
- 弹窗只能承载当前功能所需内容，不得改变全局主题、设置存储或其他弹窗行为。
