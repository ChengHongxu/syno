# @syno/ui

Syno 设计系统的 React 组件库。

## 已实现组件

### Button
三种样式（default / primary / danger）、三种尺寸、完整五态、支持加载和图标。

```tsx
import { Button } from '@syno/ui';
import '@syno/ui/styles';

<Button variant="primary" onClick={handleSave}>
  保存
</Button>

<Button variant="danger" loading>
  删除中...
</Button>
```

### Input
带标签、错误提示、辅助文字和图标槽位的输入框。

```tsx
import { Input } from '@syno/ui';

<Input
  label="邮箱地址"
  required
  type="email"
  placeholder="your@email.com"
  error={errors.email}
/>
```

### Select
基于原生 select 的下拉选择器（生产环境建议用 Radix UI）。

```tsx
import { Select } from '@syno/ui';

<Select
  label="优先级"
  options={[
    { value: 'high', label: '高' },
    { value: 'medium', label: '中' },
    { value: 'low', label: '低' },
  ]}
  value={priority}
  onChange={setPriority}
/>
```

### Modal
带焦点陷阱和键盘导航的模态框。

```tsx
import { Modal } from '@syno/ui';

<Modal
  open={isOpen}
  onClose={() => setIsOpen(false)}
  title="确认删除"
  footer={
    <>
      <Button variant="default" onClick={() => setIsOpen(false)}>取消</Button>
      <Button variant="danger" onClick={handleDelete}>删除</Button>
    </>
  }
>
  此操作不可撤销，确定要删除吗？
</Modal>
```

### Toast
轻量级消息通知系统。

```tsx
import { ToastContainer, toast } from '@syno/ui';

// 在 App 根组件添加容器
<ToastContainer />

// 使用
toast.success('保存成功');
toast.error('网络错误', '请检查连接后重试');
```

## 使用

1. 安装依赖（monorepo 中已自动链接）
2. 导入组件和样式：

```tsx
import { Button, Input } from '@syno/ui';
import '@syno/ui/styles';
```

## 开发

```bash
# 类型检查
pnpm --filter @syno/ui typecheck
```

## 设计规范

完整设计系统文档见 `design-system/syno/MASTER.md`。

所有组件遵循：
- 五态设计（default / hover / active / focus-visible / disabled）
- 深色模式适配（跟随系统 + 显式切换）
- 移动端 44px 最小触摸目标
- 键盘导航完整支持
- WCAG AA 对比度标准
