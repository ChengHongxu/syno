import React, { useState } from 'react';
import {
  Badge, Button, Checkbox, DialogFooter, Drawer, DropdownMenu, EmptyState, IconButton, Input,
  MenuItem, MenuLabel, MenuSeparator, ModalShell, RadioGroup, Select, SpaceFilterControl,
  Tabs, Tag, Textarea, ToastContainer, Tooltip, tagColors, toast,
} from '@syno/ui';
import { ShortcutHint, getCommandShortcutText } from '../components/ShortcutHint.tsx';
import './ComponentShowcase.css';

const colorNames: Record<typeof tagColors[number], string> = {
  gray: '灰色', brown: '棕色', orange: '橙色', yellow: '黄色', green: '绿色',
  teal: '青色', blue: '蓝色', purple: '紫色', pink: '粉色', red: '红色',
};

export const ComponentShowcase: React.FC = () => {
  const [modalOpen, setModalOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [nestedOpen, setNestedOpen] = useState(false);
  const [visibility, setVisibility] = useState('space');
  const [checked, setChecked] = useState(false);
  const [indeterminate, setIndeterminate] = useState(true);
  const [tab, setTab] = useState('all');
  const [space, setSpace] = useState<string | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [selectValue, setSelectValue] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  // 长列表单独一个值：和上面的「优先级」共用会让后者显示成 v98 这种原始值
  const [longValue, setLongValue] = useState('');
  // 100 项用来验证虚拟滚动：只渲染可见窗口附近的行
  const manyOptions = React.useMemo(
    () => Array.from({ length: 100 }, (_, i) => ({ value: `v${i}`, label: `选项 ${String(i + 1).padStart(3, '0')}` })),
    []
  );
  const [loading, setLoading] = useState(false);

  const handleAsyncAction = async () => {
    setLoading(true);
    toast.info('正在保存', '请稍候…');

    await new Promise(resolve => setTimeout(resolve, 2000));

    setLoading(false);
    toast.success('操作完成', '示例已保存');
  };

  return (
    <div className="showcase">
      <ToastContainer />

      <header className="showcase-header">
        <h1>组件示例</h1>
        <p>按制表键可依次体验各个控件。</p>
      </header>

      <div className="showcase-content">
        <section className="showcase-section">
          <h2>菜单与浮层</h2>
          <div className="showcase-row">
            <DropdownMenu trigger="页面操作">
              <MenuLabel>页面</MenuLabel>
              <MenuItem icon={<span aria-hidden>＋</span>} active
                shortcut={getCommandShortcutText('capture.open') ?? undefined}
                onClick={() => toast.info('已打开快速捕获')}>快速捕获</MenuItem>
              <MenuItem disabled>移动页面</MenuItem>
              <MenuSeparator />
              <MenuItem danger onClick={() => toast.info('已移至回收站')}>移至回收站</MenuItem>
            </DropdownMenu>
            <Tooltip label="查看说明"><IconButton aria-label="说明">?</IconButton></Tooltip>
            <Button variant="ghost" onClick={() => setDrawerOpen(true)}>查看详情</Button>
          </div>
          <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} title="详情"><EmptyState>暂无详情</EmptyState></Drawer>
        </section>
        <section className="showcase-section">
          <h2>标签、状态与备注</h2>
          <div className="showcase-row">
            <Badge>草稿</Badge>
            <Badge tone="info">进行中</Badge>
            <Badge tone="success">已完成</Badge>
            <Badge tone="warning">待审核</Badge>
            <Badge tone="danger">失败</Badge>
            <Badge tone="agent">Agent</Badge>
          </div>
          {(['sm', 'md'] as const).map(size => <div className="showcase-row" key={size}>{tagColors.map(color => <Tag key={color} color={color} size={size}>{colorNames[color]}</Tag>)}</div>)}
          <Textarea aria-label="备注" placeholder="备注" />
        </section>
        {/* Button 示例 */}
        <section className="showcase-section">
          <h2>按钮</h2>
          <div className="showcase-group">
            <div className="showcase-row">
              <Button variant="default">默认按钮</Button>
              <Button variant="primary">主要按钮</Button>
              <Button variant="danger">危险操作</Button>
            </div>
            <div className="showcase-row">
              <Button variant="default" size="sm">小按钮</Button>
              <Button variant="primary" size="md">中按钮</Button>
              <Button variant="danger" size="lg">大按钮</Button>
            </div>
            <div className="showcase-row">
              <Button variant="default" disabled>禁用状态</Button>
              <Button variant="primary" loading={loading} onClick={handleAsyncAction}>
                {loading ? '保存中…' : '保存示例'}
              </Button>
            </div>
          </div>
        </section>

        {/* Input 示例 */}
        <section className="showcase-section">
          <h2>文本输入</h2>
          <div className="showcase-group">
            <Input
              label="邮箱地址"
              type="email"
              placeholder="请输入邮箱地址"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
            />
            <Input
              label="密码"
              type="password"
              required
              placeholder="至少输入 8 个字符"
              helperText="密码需包含字母和数字"
            />
            {/* 只展示样式的固定值，用 defaultValue：传 value 不给 onChange
                React 会报「没有 onChange 的受控字段」，这里是刻意只读的 */}
            <Input
              label="错误示例"
              defaultValue="地址缺少域名"
              error="邮箱格式不正确"
              readOnly
            />
            <Input
              label="禁用状态"
              defaultValue="不可编辑"
              disabled
              readOnly
            />
          </div>
        </section>

        <section className="showcase-section">
          <h2>选项与筛选</h2>
          <div className="showcase-group">
            <RadioGroup aria-label="可见范围" value={visibility} onChange={setVisibility} options={[
              { value: 'space', label: '空间成员' },
              { value: 'private', label: '仅自己' },
              { value: 'public', label: '公开', disabled: true },
            ]} />
            <div className="showcase-row">
              <Checkbox id="showcase-checkbox" checked={checked} indeterminate={indeterminate}
                onChange={event => {
                  setChecked(event.currentTarget.checked);
                  setIndeterminate(false);
                }} />
              <label htmlFor="showcase-checkbox">包含子页面</label>
            </div>
            <SpaceFilterControl value={space} onChange={setSpace} spaces={[
              { id: 'design', name: '设计' },
              { id: 'engineering', name: '研发' },
            ]} />
            <Tabs aria-label="文档状态" value={tab} onChange={setTab} options={[
              { value: 'all', label: '全部', count: 12, content: '全部文档' },
              { value: 'draft', label: '草稿', count: 4, content: '草稿文档' },
              { value: 'published', label: '已发布', count: 8, content: '已发布文档' },
            ]} />
          </div>
        </section>

        {/* Select 示例 */}
        <section className="showcase-section">
          <h2>下拉选择</h2>
          <div className="showcase-group">
            <Select
              label="优先级"
              options={[
                { value: 'high', label: '高优先级' },
                { value: 'medium', label: '中优先级' },
                { value: 'low', label: '低优先级' },
              ]}
              value={selectValue}
              onChange={(v) => setSelectValue(v as string)}
              placeholder="请选择优先级"
            />
            <Select
              label="状态"
              required
              options={[
                { value: 'draft', label: '草稿' },
                { value: 'review', label: '待审核' },
                { value: 'published', label: '已发布' },
                { value: 'archived', label: '已归档', disabled: true },
              ]}
              helperText="选择文档当前状态"
            />
            <Select
              label="标签（多选）"
              multiple
              options={manyOptions}
              values={tags}
              onChange={(v) => setTags(v as string[])}
              placeholder="可多选，支持搜索"
              searchPlaceholder="搜索 100 个选项…"
              helperText="输入关键词查找标签，可选择多项。"
            />
            <Select
              label="单选（100 项）"
              options={manyOptions}
              value={longValue}
              onChange={(v) => setLongValue(v as string)}
              placeholder="打开列表，选择一项"
            />
          </div>
        </section>

        {/* Modal 示例 */}
        <section className="showcase-section">
          <h2>对话框</h2>
          <div className="showcase-group">
            <Button variant="primary" onClick={() => setModalOpen(true)}>
              打开确认对话框
            </Button>
            <div className="showcase-row">
              <span>打开命令面板</span>
              <ShortcutHint commandId="search.open" />
            </div>
          </div>
        </section>

        {/* Toast 示例 */}
        <section className="showcase-section">
          <h2>通知</h2>
          <div className="showcase-group">
            <div className="showcase-row">
              <Button
                variant="default"
                onClick={() => toast.info('信息提示', '这是一条普通消息')}
              >
                一般提示
              </Button>
              <Button
                variant="default"
                onClick={() => toast.success('操作成功', '数据已保存')}
              >
                成功提示
              </Button>
              <Button
                variant="default"
                onClick={() => toast.warning('注意', '此操作存在风险')}
              >
                风险提示
              </Button>
              <Button
                variant="default"
                onClick={() => toast.error('错误', '网络连接失败')}
              >
                错误提示
              </Button>
            </div>
          </div>
        </section>
      </div>

      <ModalShell
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="确认操作"
        footer={
          <DialogFooter hint="点击确认后将立即生效。">
            <Button variant="default" onClick={() => setModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                toast.success('已确认');
                setModalOpen(false);
              }}
            >
              确认
            </Button>
          </DialogFooter>
        }
      >
        <div className="showcase-group">
          <p>你确定要执行此操作吗？此操作不可撤销。</p>
          <div className="showcase-row">
            <DropdownMenu trigger="操作方式">
              <MenuItem onClick={() => setNestedOpen(true)}>查看详情</MenuItem>
              <MenuItem onClick={() => toast.info('已选中当前页面')}>仅当前页面</MenuItem>
            </DropdownMenu>
          </div>
        </div>
        <ModalShell open={nestedOpen} onClose={() => setNestedOpen(false)} title="操作详情" size="sm">
          <p>此操作仅影响当前页面。</p>
        </ModalShell>
      </ModalShell>
    </div>
  );
};
