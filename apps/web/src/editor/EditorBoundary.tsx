import { Component, type ErrorInfo, type ReactNode } from "react";
import styles from "./EditorBoundary.module.css";

interface Props {
  /** 切换文档时换 key，让上一个文档的错误不粘到下一个文档上 */
  nodeId: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * 编辑器的错误边界。
 *
 * 编辑器栈里任何一处抛错（Tiptap 视图未就绪、协作 provider 断线后的
 * 事务派发、用户内容里的脏数据）原本都会冒到 root，React 把整棵树卸掉，
 * 界面上只剩白屏 —— 连侧栏和「打开另一篇」的入口都没了。这里把失败
 * 圈在编辑区，标题栏和导航仍然可用。
 */
export default class EditorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    // 控制台留一份完整堆栈：界面上的那句话是给用户看的，不是给排查用的
    console.error("[editor] 渲染失败", error, info.componentStack);
  }

  override componentDidUpdate(prev: Props) {
    if (prev.nodeId !== this.props.nodeId && this.state.error) this.setState({ error: null });
  }

  override render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className={styles.fallback} role="alert">
        <strong>编辑区出错了</strong>
        <span>这篇文档没能渲染出来。内容仍保存在服务端，换一篇再回来通常就好了。</span>
        <button
          className={styles.retry}
          onClick={() => this.setState({ error: null })}
          type="button"
        >
          重试
        </button>
        <code className={styles.detail}>{this.state.error.message}</code>
      </div>
    );
  }
}
