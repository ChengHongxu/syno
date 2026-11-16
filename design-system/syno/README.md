# Syno Design System

> **版本**: v1.0  
> **状态**: Active  
> **最后更新**: 2024-11-14

## 文档导航

- **[MASTER.md](./MASTER.md)** - 完整设计系统规范（必读）
- **[prototype-notion.html](./prototype-notion.html)** - 交互式设计原型

## 快速开始

1. **阅读 MASTER.md** - 了解色彩、字体、间距、组件规范
2. **查看原型** - 在浏览器中打开 `prototype-notion.html`
3. **复制代码** - 从原型或 MASTER.md 复制 CSS tokens 到项目

## 核心设计 Token

```css
/* 快速复制到你的项目 */
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');

:root {
  /* 纸墨色系 */
  --paper: #FBFAF7;
  --surface: #FFFFFF;
  --surface-sunk: #F3F1EC;
  --hairline: #E4E1DA;
  --ink: #191A17;
  --ink-2: #4A4D47;
  --ink-3: #7C8079;
  
  /* Agent 色 */
  --agent: #0F7A6C;
  --agent-wash: #E8F2EF;
  --agent-ink: #0B5A50;
  
  /* 间距 */
  --space-xs: 4px;
  --space-sm: 8px;
  --space-md: 12px;
  --space-lg: 16px;
  --space-xl: 24px;
  --space-2xl: 32px;
  
  /* 圆角 */
  --radius-sm: 3px;
  --radius-md: 6px;
  --radius-lg: 10px;
  
  /* 字体 */
  --font-ui: "Inter", "PingFang SC", system-ui, sans-serif;
  --font-body: "Source Serif 4", "Noto Serif SC", serif;
  --font-mono: "JetBrains Mono", monospace;
}
```

## 实施计划

按优先级从高到低：

### 第一阶段：M1 收尾 + UI 基础（1-2 周）
- [ ] 建立设计系统组件库
- [ ] 编辑器体验打磨
- [ ] 表格视图补完

### 第二阶段：数据库多视图（3 周）
- [ ] 看板视图
- [ ] 列表视图
- [ ] 日历视图（可选）
- [ ] 字段类型扩展

### 第三阶段：链接与搜索（2 周）
- [ ] [[双链]]系统
- [ ] 搜索体验优化

### 第四阶段：UI 精致化（2 周）
- [ ] 视觉细节打磨
- [ ] 响应式布局
- [ ] 性能优化

详见 [实施计划文档](./implementation-plan.md)

## 设计原则

1. **纸与墨** - 中性偏暖的底色 + 近黑文字 + 一种克制的青绿色
2. **键盘优先** - 所有操作都有键盘路径
3. **内容让路** - 最大化内容空间
4. **作者可见** - 人类与 Agent 的笔迹可区分

## 联系方式

- 负责人: @chenghongxu
- 文档问题: 提交 Issue
- 设计建议: 提 PR 到 MASTER.md
