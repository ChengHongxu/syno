# Syno Design System - Master Document

> **版本**: v1.0  
> **最后更新**: 2024-11-14  
> **状态**: Active - 所有新页面和组件必须遵循本规范

---

## 设计理念

Syno 是一个人机协作的知识工作空间。设计语言围绕一个核心命题展开：

**"这页字怎么读得舒服，同时怎么让人一眼看出这段是谁写的"**

我们用**墨色的层次与边注的排版**来区分作者——这是出版物的做法，也最耐看。

### 核心原则

1. **纸与墨** - 中性偏暖的纸色底，近黑的墨色文字，一种克制的颜色（青绿）用于 Agent
2. **键盘优先，鼠标兜底** - 所有操作都有键盘路径
3. **内容让路** - 给内容最大的垂直空间，顶部不设全局顶栏
4. **等待是可解释的** - 永远告诉用户"在做什么"而不是转圈
5. **空状态是邀请** - 具体的下一步，不写空话

---

## 色彩系统

### 主色板 - 纸墨色系

```css
:root {
  /* 纸 - 暖色调底色 */
  --paper:        #FBFAF7;  /* 画布底色，带一点暖 */
  --surface:      #FFFFFF;  /* 卡片、弹层、侧栏 */
  --surface-sunk: #F3F1EC;  /* 代码块、输入框、表头 */
  --hairline:     #E4E1DA;  /* 唯一的分隔线颜色 */

  /* 墨 - 文字层次 */
  --ink:          #191A17;  /* 正文 */
  --ink-2:        #4A4D47;  /* 次级文字、图标 */
  --ink-3:        #7C8079;  /* 占位、元信息、时间戳 */

  /* Agent - 唯一彩色 */
  --agent:        #0F7A6C;  /* 深青绿：Agent 痕迹、身份 */
  --agent-wash:   #E8F2EF;  /* Agent 块背景、高亮底色 */
  --agent-ink:    #0B5A50;  /* Agent 相关文字 */

  /* 语义色 */
  --danger:       #B3261E;  /* 删除、不可逆操作 */
  --warn:         #9A5B00;  /* L2 风险、待审 */
  --ok:           #2E6B3A;  /* 已批准、已验证 */
}
```

### 深色模式

```css
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --paper:        #16171A;  /* 夜读纸 */
    --surface:      #1D1F22;
    --surface-sunk: #0F1012;
    --hairline:     #2A2C2F;
    
    --ink:          #E8E6E1;  /* 正文提亮 */
    --ink-2:        #9B9994;
    --ink-3:        #6C6A66;  /* 确保 4.5:1 对比度 */
    
    --agent:        #5FC7B6;  /* Agent 色提亮 */
    --agent-wash:   #1A3430;
    --agent-ink:    #7FD9CA;
    
    color-scheme: dark;
  }
}

:root[data-theme="dark"] {
  /* 同上，确保显式切换也生效 */
  --paper: #16171A;
  --surface: #1D1F22;
  --surface-sunk: #0F1012;
  --hairline: #2A2C2F;
  --ink: #E8E6E1;
  --ink-2: #9B9994;
  --ink-3: #6C6A66;
  --agent: #5FC7B6;
  --agent-wash: #1A3430;
  --agent-ink: #7FD9CA;
  color-scheme: dark;
}
```

### 使用规则

- ✅ **正文对比度 ≥ 7:1**（`--ink` on `--paper`）
- ✅ **次级文字 ≥ 4.5:1**（WCAG AA）
- ✅ **深色模式单独验证**对比度
- ❌ **不使用纯黑**（#000）或纯白（#FFF）
- ❌ **Agent 色之外不引入其他品牌色**

---

## 字体系统

### 字体栈

```css
:root {
  /* UI - 侧栏、按钮、表单、表格 */
  --font-ui: "Inter", "PingFang SC", "HarmonyOS Sans SC", 
             "Noto Sans SC", system-ui, sans-serif;
  
  /* 正文 - 阅读与编辑（中文衬线） */
  --font-body: "Source Serif 4", "Noto Serif SC", "Songti SC", 
               "Source Han Serif SC", serif;
  
  /* 代码 / ID / 元数据 */
  --font-mono: "JetBrains Mono", "SF Mono", ui-monospace, monospace;
}
```

### 字阶与行高

| 用途 | 字号 / 行高 | 字重 | 字体 | 说明 |
|------|-------------|------|------|------|
| 文档标题 | 40px / 1.2 | 700 | body | 文档顶部唯一大标题 |
| H1 | 28px / 1.3 | 600 | body | 段前 1.5em，段后 0.6em |
| H2 | 22px / 1.3 | 600 | body | 段前 1.2em，段后 0.4em |
| H3 | 18px / 1.4 | 600 | body | 段前 1em |
| 正文 | 17px / 1.9 | 400 | body | **中文字距 0.01em** |
| UI 文字 | 13px / 1.5 | 400 | ui | 侧栏、按钮、表单 |
| 小标签 | 11px / 1.4 | 500 | ui | 状态徽章、时间戳 |
| 代码 | 12px / 1.6 | 400 | mono | 块内、行内 |

### 排版规则

- ✅ **正文栏宽** `min(68ch, 720px)`，居中偏左
- ✅ **左侧边注区** 64px，放作者标记与评论
- ✅ **标题只靠字重与间距区分**，不靠字号跳跃
- ✅ **链接用下划线**（`text-underline-offset: 3px`），不用蓝色
- ❌ **不用全大写标签**
- ❌ **不给标题加 eyebrow**
- ❌ **不用 `·` 拼接元信息串**

---

## 间距系统

### 间距级别（8px 基准）

```css
:root {
  --space-2xs: 2px;   /* 微调 */
  --space-xs:  4px;   /* 图标与文字间隙 */
  --space-sm:  8px;   /* 小组件内边距 */
  --space-md:  12px;  /* 标准内边距 */
  --space-lg:  16px;  /* 卡片内边距、段落间距 */
  --space-xl:  24px;  /* 区块间距 */
  --space-2xl: 32px;  /* 大区块间距 */
  --space-3xl: 48px;  /* 页面顶部留白 */
}
```

### 应用规则

- ✅ 使用 `gap` 而非 `margin`（避免塌陷）
- ✅ 同一层级元素用同一间距
- ✅ 垂直 rhythm：段落间距 = 行高的倍数
- ❌ 不用魔法数字（17px、23px）

---

## 圆角与阴影

### 圆角

```css
:root {
  --radius-sm: 3px;   /* 按钮、徽章 */
  --radius-md: 6px;   /* 卡片、输入框 */
  --radius-lg: 10px;  /* 弹层、模态框 */
}
```

**规则**：只用这 3 档，内圆角比外圆角小 2px。

### 阴影

```css
:root {
  --shadow-sm:  0 1px 2px rgba(25,26,23,.06);
  --shadow-md:  0 2px 6px rgba(25,26,23,.08);
  --shadow-pop: 0 1px 2px rgba(25,26,23,.06), 
                0 8px 24px -8px rgba(25,26,23,.18);
}
```

**规则**：只用于真正浮起的元素（弹层、tooltip、拖拽预览）。

---

## 布局系统

### 三栏骨架

```
┌─────────────┬───────────────────────────────────┬─────────────┐
│  Rail       │  Canvas                           │  Panels     │
│  264px      │  flex: 1                          │  320px      │
│             │                                   │             │
│ 空间树      │  ┌ 面包屑 + 动作 ─────────────┐   │  （按需）   │
│ 收件箱      │  │ 标题                        │   │  收件箱     │
│ Agent在线   │  │                             │   │  反向链接   │
│             │  │ ▎ 正文（左边注：作者标记）   │   │  Agent面板  │
│             │  │ ▎                            │   │  评论       │
│             │  └─────────────────────────────┘   │             │
└─────────────┴───────────────────────────────────┴─────────────┘
```

### 响应式断点

| 宽度 | 布局 | 说明 |
|------|------|------|
| < 768px | Rail 折叠，Panel 变抽屉 | 移动端单栏 |
| 768-1024px | Rail 可折叠 | 平板 |
| > 1024px | 完整三栏 | 桌面 |

### Rail 规则

- 宽度固定 264px
- 可折叠为 48px 图标条（`⌘\`）
- 专注模式全隐
- 底部固定「Agent 在线」区

### Canvas 规则

- 顶部面包屑吸附，滚动时淡出
- **不设全局顶栏**
- 内容区 max-width: 900px（编辑器）

### Panels 规则

- **互斥抽屉式**：同时只开一个
- 宽度固定 320px
- `⌘⇧I` 切换收件箱

---

## 作者痕迹层（核心差异点）

这是 Syno 最独特的视觉语法，用于区分人类与 Agent 的笔迹。

### 视觉规则

| 作者 | 视觉表现 |
|------|----------|
| 人类（本人） | 无标记 |
| 人类（他人） | 左侧 2px 边注点，hover 显示姓名色块 |
| **Agent** | 块左缘 2px `--agent` 竖线贯穿连续块；块首行右侧挂 11px Agent 字形 |
| Agent 未审阅 | 竖线外侧加 `--agent-wash` 60% 背景（"未干的墨"） |
| Agent 建议 | 虚线轮廓，文字 `--ink-2`，可一键接受/拒绝 |

### 实现要点

```css
.block[data-author-kind="agent"] {
  border-left: 2px solid var(--agent);
  padding-left: 14px; /* 竖线 + 12px */
  position: relative;
}

.block[data-author-kind="agent"][data-reviewed="false"] {
  background: linear-gradient(
    90deg, 
    var(--agent-wash) 0%, 
    transparent 100%
  );
}

.block[data-author-kind="agent"]::after {
  content: '🤖'; /* 替换为 SVG */
  position: absolute;
  top: 4px;
  right: -24px;
  width: 16px;
  height: 16px;
  opacity: 0.6;
}
```

**测试标准**：关掉视觉层，仍能导出「谁写了哪块」的 JSON。

---

## 交互原则

### 五态设计

所有可交互元素必须有：

1. **Default** - 默认态
2. **Hover** - 背景 `--surface-sunk`，过渡 100ms
3. **Active** - 背景加深 10%
4. **Focus** - 2px 外描边 `--agent`，offset 2px
5. **Disabled** - opacity 0.4，cursor not-allowed

### 动效规则

```css
/* 只用于状态变化 */
.transition-standard {
  transition: background 100ms ease,
              border-color 100ms ease,
              transform 100ms ease;
}

/* Agent 块出现 */
.block-agent-enter {
  animation: agent-reveal 180ms ease-out;
}

@keyframes agent-reveal {
  from {
    border-left-width: 0;
    opacity: 0;
  }
  to {
    border-left-width: 2px;
    opacity: 1;
  }
}
```

**规则**：
- ✅ 状态变化用动画（块出现、提案批准）
- ✅ 尊重 `prefers-reduced-motion`
- ❌ 不用旋转、弹跳、复杂 timing function

### 键盘导航

| 快捷键 | 功能 |
|--------|------|
| `⌘K` | 命令面板 |
| `⌘P` | 快速跳转 |
| `⌘\` | 切换侧栏 |
| `⌘⇧I` | 收件箱 |
| `/` | 斜杠菜单 |
| `⌘⇧Enter` | 接受 Agent 建议 |
| `⌘⇧Backspace` | 拒绝 Agent 建议 |

---

## 组件规范

### 按钮

```css
.btn {
  padding: 6px 12px;
  border-radius: var(--radius-sm);
  border: none;
  background: transparent;
  color: var(--ink-2);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 100ms;
}

.btn:hover {
  background: var(--surface-sunk);
}

.btn-primary {
  background: var(--agent);
  color: white;
}

.btn-primary:hover {
  background: var(--agent-ink);
}

.btn-danger {
  color: var(--danger);
}

.btn-danger:hover {
  background: rgba(179, 38, 30, 0.1);
}
```

### 输入框

```css
.input {
  padding: 8px 12px;
  border: 1.5px solid var(--hairline);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
  font-size: 14px;
  font-family: var(--font-ui);
  transition: border-color 100ms;
}

.input:hover {
  border-color: var(--ink-3);
}

.input:focus {
  outline: none;
  border-color: var(--agent);
  box-shadow: 0 0 0 3px var(--agent-wash);
}

.input::placeholder {
  color: var(--ink-3);
}
```

### 徽章（Tag）

```css
.tag {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
}

.tag-agent {
  background: var(--agent-wash);
  color: var(--agent-ink);
}

.tag-danger {
  background: rgba(179, 38, 30, 0.15);
  color: var(--danger);
}

.tag-warn {
  background: rgba(154, 91, 0, 0.15);
  color: var(--warn);
}

.tag-ok {
  background: rgba(46, 107, 58, 0.15);
  color: var(--ok);
}
```

### 卡片

```css
.card {
  background: var(--surface);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-md);
  padding: var(--space-lg);
  transition: all 100ms;
}

.card:hover {
  border-color: var(--ink-3);
  box-shadow: var(--shadow-sm);
}

.card-header {
  margin-bottom: var(--space-md);
  font-weight: 600;
  font-size: 14px;
}

.card-body {
  font-size: 13px;
  line-height: 1.5;
  color: var(--ink-2);
}
```

---

## 数据库视图规范

### 表格视图

- **行高** 40px（最小触摸目标 44px）
- **表头** 背景 `--surface-sunk`，字重 500
- **行 hover** 背景 `--surface-sunk`，过渡 50ms
- **列宽** 可拖拽，最小 100px
- **筛选器** 弹出式，不遮挡内容

### 看板视图

- **列宽** 280px 固定，水平滚动
- **列间距** 16px
- **卡片间距** 8px
- **卡片圆角** 4px
- **拖拽预览** 50% 透明度 + 8px 偏移

### 日历视图

- **月视图** 6 行 × 7 列网格
- **日期单元格** 最小 80px × 80px
- **事件条** 高度 20px，圆角 3px
- **今天高亮** 边框 2px `--agent`

---

## 无障碍规范

### 最低要求（M1 必达）

- ✅ **对比度** 正文 ≥ 7:1，UI 文字 ≥ 4.5:1
- ✅ **键盘可达** 所有功能有键盘路径
- ✅ **焦点可见** 2px 外描边，不用 `outline: none`
- ✅ **Alt text** 所有图片、图标
- ✅ **ARIA labels** 图标按钮、自定义控件

### 进阶要求（M3）

- ✅ **屏幕阅读器** 测试主要流程
- ✅ **语义 HTML** `<nav>`、`<main>`、`<article>`
- ✅ **跳转链接** 跳到主内容
- ✅ **错误提示** aria-live 区域

---

## 开发规范

### CSS 架构

```
src/styles/
├── tokens.css          # 本文档的 CSS 变量
├── reset.css           # 最小化 reset
├── typography.css      # 字体加载 + 全局排版
├── layout.css          # 三栏骨架
└── components/
    ├── button.css
    ├── input.css
    ├── card.css
    └── ...
```

### 命名约定

- **CSS 类名** BEM：`.block-element--modifier`
- **CSS 变量** kebab-case：`--agent-wash`
- **组件文件** PascalCase：`BlockEditor.tsx`

### 浏览器支持

- Chrome/Edge 最新两个版本
- Firefox 最新两个版本
- Safari 最新两个版本
- 移动端 iOS 15+、Android Chrome 最新

---

## 审查清单

### 新组件上线前

- [ ] 五态都有（default/hover/active/focus/disabled）
- [ ] 深色模式正确
- [ ] 键盘可操作
- [ ] 焦点环可见
- [ ] 触摸目标 ≥ 44px
- [ ] 文字对比度达标
- [ ] `prefers-reduced-motion` 生效
- [ ] 使用设计 token（不硬编码颜色）
- [ ] 间距来自 `--space-*` 级别

### 新页面上线前

- [ ] 响应式（375px / 768px / 1440px 无横滚动）
- [ ] 加载骨架屏匹配最终布局
- [ ] 空状态有明确引导
- [ ] 错误状态说清"什么失败了"和"怎么办"
- [ ] 首屏 < 1.5s
- [ ] 文档切换 < 200ms

---

## 维护与演进

### 版本更新流程

1. 提案阶段：提 PR 到本文档，说明变更原因
2. 审查阶段：团队 review，确保不破坏现有规范
3. 发布阶段：合并后更新版本号，通知所有开发者
4. 迁移阶段：旧组件逐步对齐新规范

### 不可更改项（除非重大版本）

- 色彩 token 名称（`--agent` 不能改名）
- 间距级别数量（保持 7 档）
- 核心快捷键（`⌘K` 不能改用途）

### 可演进项

- 新增组件样式
- 补充交互模式
- 优化动效细节
- 扩展语义色

---

## 参考资源

- [Notion 官方设计](https://www.notion.so)
- [Obsidian 键盘流](https://obsidian.md)
- [WCAG 2.1 AA 标准](https://www.w3.org/WAI/WCAG21/quickref/)
- [Material Design 3](https://m3.material.io)（只参考交互，不参考视觉）

---

**生效日期**: 2024-11-14  
**负责人**: @chenghongxu  
**下次审查**: M2 结束后（约 2025-01）
