import { useEffect, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { callOp } from "../../lib/api.ts";
import { getCachedDocMeta, putCachedDocMeta } from "../../lib/doc-cache.ts";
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
  const [liveTitle, setLiveTitle] = useState(
    () => (nodeId ? getCachedDocMeta(nodeId)?.title : "") || storedTitle,
  );
  const [liveIcon, setLiveIcon] = useState(
    () => (nodeId ? readPageIcon(getCachedDocMeta(nodeId)?.props) : "") || storedIcon,
  );

  useEffect(() => {
    setCtx(getInlineDbContext(editor));
    return subscribeInlineDbContext(() => {
      setCtx(getInlineDbContext(editor));
    });
  }, [editor]);

  useEffect(() => {
    const cached = nodeId ? getCachedDocMeta(nodeId) : null;
    setLiveTitle(cached?.title || storedTitle);
    setLiveIcon(readPageIcon(cached?.props) || storedIcon);
  }, [nodeId, storedTitle, storedIcon]);

  // 后台同步子页面最新标题与图标：命中 doc-cache 时跳过重复 node.get RPC
  useEffect(() => {
    if (!nodeId || !ctx.token) return;
    const cached = getCachedDocMeta(nodeId);
    if (cached) {
      if (cached.title) setLiveTitle(cached.title);
      const iconVal = readPageIcon(cached.props);
      if (iconVal) setLiveIcon(iconVal);
      return;
    }
    let cancelled = false;
    callOp<{ node: { id: string; title: string; spaceId?: string; props?: Record<string, unknown>; updatedAt?: string } }>(
      "node.get",
      { nodeId, includeDoc: false },
      ctx.token,
    )
      .then((res) => {
        if (cancelled) return;
        if (res.node.spaceId) {
          putCachedDocMeta({
            id: res.node.id,
            title: res.node.title,
            spaceId: res.node.spaceId,
            props: res.node.props,
            updatedAt: res.node.updatedAt,
          });
        }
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
