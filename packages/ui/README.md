# `@syno/ui`

同知（Syno）前端使用的 React 基础 UI 原语组件库，消费 `apps/web/src/styles/tokens.css` 中定义的设计令牌。

## 已导出组件与工具

### `Button` 与 `IconButton`

`Button` 支持 5 种样式变体（`secondary` 默认 / `default` / `ghost` / `primary` / `danger`）、3 种尺寸（`sm` / `md` / `lg`）、加载状态（`loading`）及左右图标槽位（`iconLeft` / `iconRight`）。`IconButton` 默认使用 `ghost` 变体，适合工具栏紧凑图标按钮。

```tsx
import { Button, IconButton } from '@syno/ui';
import '@syno/ui/styles';

<Button variant="primary" onClick={handleSave}>
  保存
</Button>

<Button variant="danger" loading>
  删除中...
</Button>
```

### `Input` 与 `Textarea`

`Input` 支持标签（`label`）、必填标记（`required`）、错误提示（`error` + `aria-invalid`）、辅助说明（`helperText`）、3 种尺寸及左右图标槽位。`Textarea` 提供统一边框与焦点样式的文本域封装。

```tsx
import { Input, Textarea } from '@syno/ui';

<Input
  label="邮箱地址"
  required
  type="email"
  placeholder="your@email.com"
  error={errors.email}
/>
```

### `Select`

自绘交互式 Combobox（非浏览器原生 `<select>`），支持关键字搜索过滤、多选标签展示（Backspace 删除末项）、超过 100 项时自动启用虚拟滚动（固定行高 36px），以及完整的键盘方向键、Enter、Esc 和 Tab 导航。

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

### `Modal`、`ModalShell` 与 `Drawer`

`Modal` 通过 Portal 渲染到 `document.body`，内置焦点陷阱、打开前后焦点恢复、Esc 关闭、滚动锁定以及 4 档尺寸（`sm` / `md` / `lg` / `xl`），支持 `inline` 与非模态模式。`ModalShell` 为 `Modal` 别名；`Drawer` 以侧滑抽屉形态封装 `Modal`。

```tsx
import { Button, Modal } from '@syno/ui';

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

### `Menu`、`Popover` 与 `Tooltip`

- `Menu`、`MenuItem`、`MenuSeparator`、`MenuLabel`：支持方向键上下循环切换焦点（自动跳过禁用项）。
- `Popover`：锚定触发器展示浮层，支持上下方向（`side`）、箭头指示与 Esc/失焦关闭。
- `Tooltip`：通过 `aria-describedby` 关联提示文案。

### `Tag` 与 `EmptyState`

- `Tag`：复用 `--tag-*` 10 色语义变量（`gray` / `brown` / `orange` / `yellow` / `green` / `teal` / `blue` / `purple` / `pink` / `red`），支持 `sm` / `md` 两档尺寸。
- `EmptyState`：统一的空状态占位容器。

### `Toast` 与 `ToastContainer`

轻量级通知系统，支持 `info` / `success` / `warning` / `error` 四种状态与自动消失时间配置。

```tsx
import { ToastContainer, toast } from '@syno/ui';

<ToastContainer />

toast.success('保存成功');
toast.error('操作失败', '请检查网络后重试');
```

### 辅助常量

导出 `focusVisible`（`'ui-focus-visible'`）与 `reducedMotion`（`'ui-reduced-motion'`）类名常量，以及 `tagColors` 调色板枚举。

## 开发与校验

```bash
# 类型检查
pnpm --filter @syno/ui typecheck
```

启动 Web 开发服务器后，可在浏览器访问 `http://localhost:5173/?showcase` 查看各组件的交互演示。完整视觉与令牌约束见[设计系统规范](../../docs/developer/design-system.md)。
