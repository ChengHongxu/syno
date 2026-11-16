import React, { useState } from 'react';
import { Button, Input, Select, Modal, toast, ToastContainer } from '@syno/ui';
import '@syno/ui/styles';
import './ComponentShowcase.css';

export const ComponentShowcase: React.FC = () => {
  const [modalOpen, setModalOpen] = useState(false);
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
    toast.info('操作开始', '模拟异步操作...');

    await new Promise(resolve => setTimeout(resolve, 2000));

    setLoading(false);
    toast.success('操作完成', '所有步骤已成功执行');
  };

  return (
    <div className="showcase">
      <ToastContainer />

      <header className="showcase-header">
        <h1>Syno 组件库</h1>
        <p>基于 MASTER.md 设计系统的 React 组件</p>
      </header>

      <div className="showcase-content">
        {/* Button 示例 */}
        <section className="showcase-section">
          <h2>Button 按钮</h2>
          <div className="showcase-group">
            <div className="showcase-row">
              <Button variant="default">默认按钮</Button>
              <Button variant="primary">主要按钮</Button>
              <Button variant="danger">危险按钮</Button>
            </div>
            <div className="showcase-row">
              <Button variant="default" size="sm">小按钮</Button>
              <Button variant="primary" size="md">中按钮</Button>
              <Button variant="danger" size="lg">大按钮</Button>
            </div>
            <div className="showcase-row">
              <Button variant="default" disabled>禁用状态</Button>
              <Button variant="primary" loading={loading} onClick={handleAsyncAction}>
                {loading ? '加载中...' : '异步操作'}
              </Button>
            </div>
          </div>
        </section>

        {/* Input 示例 */}
        <section className="showcase-section">
          <h2>Input 输入框</h2>
          <div className="showcase-group">
            <Input
              label="邮箱地址"
              type="email"
              placeholder="your@email.com"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
            />
            <Input
              label="密码"
              type="password"
              required
              placeholder="至少 8 位字符"
              helperText="密码需包含字母和数字"
            />
            {/* 只展示样式的固定值，用 defaultValue：传 value 不给 onChange
                React 会报「没有 onChange 的受控字段」，这里是刻意只读的 */}
            <Input
              label="错误示例"
              defaultValue="invalid@"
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

        {/* Select 示例 */}
        <section className="showcase-section">
          <h2>Select 下拉选择</h2>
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
              helperText="搜索过滤 + 多选 + 虚拟滚动"
            />
            <Select
              label="单选（100 项）"
              options={manyOptions}
              value={longValue}
              onChange={(v) => setLongValue(v as string)}
              placeholder="下拉即虚拟滚动"
            />
          </div>
        </section>

        {/* Modal 示例 */}
        <section className="showcase-section">
          <h2>Modal 模态框</h2>
          <div className="showcase-group">
            <Button variant="primary" onClick={() => setModalOpen(true)}>
              打开模态框
            </Button>
          </div>
        </section>

        {/* Toast 示例 */}
        <section className="showcase-section">
          <h2>Toast 通知</h2>
          <div className="showcase-group">
            <div className="showcase-row">
              <Button
                variant="default"
                onClick={() => toast.info('信息提示', '这是一条普通消息')}
              >
                Info
              </Button>
              <Button
                variant="default"
                onClick={() => toast.success('操作成功', '数据已保存')}
              >
                Success
              </Button>
              <Button
                variant="default"
                onClick={() => toast.warning('注意', '此操作存在风险')}
              >
                Warning
              </Button>
              <Button
                variant="default"
                onClick={() => toast.error('错误', '网络连接失败')}
              >
                Error
              </Button>
            </div>
          </div>
        </section>
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="确认操作"
        footer={
          <>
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
          </>
        }
      >
        <p>你确定要执行此操作吗？此操作不可撤销。</p>
        <p style={{ marginTop: '12px', fontSize: '12px', color: 'var(--ink-3)' }}>
          点击确认后将立即生效。
        </p>
      </Modal>
    </div>
  );
};
