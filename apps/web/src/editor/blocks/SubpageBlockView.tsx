import { useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { callOp } from "../../lib/api.ts";
import { readPageIcon } from "../../lib/page-identity.ts";
import { getInlineDbContext, subscribeInlineDbContext } from "./inlineDatabaseRuntime.ts";
import { FileDocIcon } from "../../components/icons.tsx";
import styles from "./SubpageBlockView.module.css";

export function SubpageBlockView({
  node,
  selected,
  editor,
}: NodeViewProps) {
  const nodeId = typeof node.attrs["nodeId"] === "string" ? node.attrs["nodeId"] : "";
  const storedTitle = typeof node.attrs["title"] === "string" ? node.attrs["title"] : "";
  const storedIcon = typeof node.attrs["icon"] === "string" ? node.attrs["icon"] : "";

  const [ctx, setCtx] = useState(() => getInlineDbContext(editor));
  const [liveTitle, setLiveTitle] = useState(storedTitle);
  const [liveIcon, setLiveIcon] = useState(storedIcon);

  useEffect(() => {
    setCtx(getInlineDbContext(editor));
    return subscribeInlineDbContext(() => {
      setCtx(getInlineDbContext(editor));
    });
  }, [editor]);

  useEffect(() => {
    setLiveTitle(storedTitle);
    setLiveIcon(storedIcon);
  }, [storedTitle, storedIcon]);

  // 后台同步子页面最新标题与图标（静默降级，不闪烁）
  useEffect(() => {
    if (!nodeId || !ctx.token) return;
    let cancelled = false;
    callOp<{ node: { id: string; title: string; props?: Record<string, unknown> } }>(
      "node.get",
      { nodeId, includeDoc: false },
      ctx.token,
    )
      .then((res) => {
        if (cancelled) return;
        if (res.node.title) setLiveTitle(res.node.title);
        const iconVal = readPageIcon(res.node.props);
        if (iconVal) {
          setLiveIcon(iconVal);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [nodeId, ctx.token]);

  const displayTitle = liveTitle || "未命名子页面";

  return (
    <NodeViewWrapper
      as="div"
      className={styles.wrap}
      data-type="subpage"
      data-testid="subpage-block"
      data-node-id={nodeId}
      data-selected={selected ? "true" : undefined}
      contentEditable={false}
    >
      <button
        type="button"
        className={styles.row}
        data-block-interactive="true"
        data-testid="subpage-open-btn"
        disabled={!nodeId}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (nodeId) ctx.onNavigateNode?.(nodeId);
        }}
        title={nodeId ? `打开子页面「${displayTitle}」` : "子页面未关联"}
      >
        <span className={styles.left}>
          <span className={styles.iconBox} aria-hidden>
            {liveIcon ? liveIcon : <FileDocIcon size={16} />}
          </span>
          <span className={styles.title}>{displayTitle}</span>
        </span>
        <span className={styles.hint}>打开子页面 →</span>
      </button>
    </NodeViewWrapper>
  );
}
