# Syno Design System

> **版本**: v1.1  
> **状态**: Active（与 `apps/web/src/styles/tokens.css` 实时对齐）

## 文档导航

- **[docs/03-design.md](../../docs/03-design.md)** — 视觉与交互设计方向（唯一权威规范入口）
- **[MASTER.md](./MASTER.md)** — 完整设计系统参考手册
- **[apps/web/src/styles/tokens.css](../../apps/web/src/styles/tokens.css)** — 浅色与字号/间距/布局令牌真值源
- **[apps/web/src/styles/tokens.dark.css](../../apps/web/src/styles/tokens.dark.css)** — 深色主题覆盖令牌
- **[prototype-notion.html](./prototype-notion.html)** — 交互式设计原型

## 令牌校验门禁

所有前端样式模块（`apps/web/src/**/*.module.css`）均由脚本强制检查令牌一致性（零内联十六进制色值、零裸字号、零未定义变量、间距对齐 8px 阶梯）：

```bash
pnpm lint:design --strict
```

## 核心设计 Token 速览

完整定义请直接引用 `apps/web/src/styles/tokens.css` 中的语义变量，切勿硬编码色值或字号：

- **纸与墨**：`--paper` / `--surface` / `--surface-sunk` / `--hover` / `--hairline` / `--ink` / `--ink-2` / `--ink-3`
- **Agent 专属语义色**：`--agent` / `--agent-wash` / `--agent-ink`（仅用于 Agent 身份、左侧边注与未复核态）
- **交互与语义色**：`--accent` / `--btn-primary-bg` / `--btn-primary-ink` / `--danger` / `--danger-wash` / `--warn` / `--ok`
- **字号与间距阶梯**：`--text-2xs`（11px）至 `--text-4xl`（40px）；`--space-2xs`（2px）至 `--space-3xl`（48px）；控件高度 `--control-sm/md/lg`（24/28/32px）

## 体验基线与设计原则

1. **纸与墨** — 中性偏暖的底色 + 近黑文字 + 克制的青绿色（Agent 唯一彩色）
2. **Notion 级人类 UI/UX 基线** — 高密度排版、键盘优先、无原生弹窗（统一 `ConfirmDialog` / `ModalShell`）
3. **内容让路** — 顶栏极简、抽屉互斥，最大化写作与阅读画布空间
4. **人机笔迹可分、出处可溯** — 通过 `AuthorGutter` 左竖线、未复核 wash 与块级 `provenance` 悬浮卡清晰呈现 Agent 改动来源与依据
