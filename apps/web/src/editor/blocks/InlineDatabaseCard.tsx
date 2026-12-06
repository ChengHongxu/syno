import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { CollectionViewsProps } from "../collection/optionUtils.ts";
import { callOp } from "../../lib/api.ts";
import {
  getInlineDbContext,
  subscribeInlineDbContext,
  type InlineDbRuntimeContext,
} from "./inlineDatabaseRuntime.ts";
import styles from "./InlineDatabaseView.module.css";

const LazyCollectionPane = lazy(() => import("../collection/CollectionPane.tsx"));

type ViewMode = "table" | "kanban" | "calendar" | "list";

function normalizeViewType(raw: unknown): ViewMode {
  return raw === "kanban" || raw === "calendar" || raw === "list" ? raw : "table";
}

interface CollectionNodeMeta {
  id: string;
  title: string;
  type: string;
  props?: Record<string, unknown>;
}

export default function InlineDatabaseCard({
  collectionId,
  rawViewType,
  rawViewConfig,
  linked,
  editable,
  editor,
  updateAttributes,
  deleteNode,
}: {
  collectionId: string;
  rawViewType: unknown;
  rawViewConfig: unknown;
  linked: boolean;
  editable: boolean;
  editor: Editor;
  updateAttributes: (attrs: Record<string, unknown>) => void;
  deleteNode: () => void;
}) {
  const viewType = normalizeViewType(rawViewType);

  const [ctx, setCtx] = useState<InlineDbRuntimeContext>(() => getInlineDbContext(editor));
  const [meta, setMeta] = useState<CollectionNodeMeta | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">(
    collectionId ? "loading" : "error",
  );
  const [errMsg, setErrMsg] = useState<string>(collectionId ? "" : "缺少目标数据库标识");

  useEffect(() => {
    setCtx(getInlineDbContext(editor));
    return subscribeInlineDbContext(() => {
      setCtx(getInlineDbContext(editor));
    });
  }, [editor]);

  useEffect(() => {
    if (!collectionId) {
      setMeta(null);
      setStatus("error");
      setErrMsg("缺少目标数据库标识");
      return;
    }
    if (!ctx.token) {
      setStatus("loading");
      return;
    }
    let cancelled = false;
    setStatus("loading");
    setErrMsg("");
    callOp<{ node: CollectionNodeMeta }>(
      "node.get",
      { nodeId: collectionId, includeDoc: false },
      ctx.token,
    )
      .then((res) => {
        if (cancelled) return;
        if (res.node.type !== "collection") {
          setMeta(null);
          setStatus("error");
          setErrMsg("关联目标不是数据库节点");
          return;
        }
        setMeta(res.node);
        setStatus("ready");
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setMeta(null);
        setStatus("error");
        setErrMsg(err instanceof Error ? err.message : "目标数据库已被删除或无权访问");
      });
    return () => {
      cancelled = true;
    };
  }, [collectionId, ctx.token]);

  const handleViewChange = useCallback(
    (next: ViewMode) => {
      if (!editable || next === viewType) return;
      updateAttributes({ viewType: next });
    },
    [editable, viewType, updateAttributes],
  );

  const handleViewConfigChange = useCallback(
    (next: CollectionViewsProps) => {
      if (!editable) return;
      updateAttributes({ viewConfig: next });
    },
    [editable, updateAttributes],
  );

  const handleTitleChange = useCallback(
    (nextTitle: string) => {
      setMeta((cur) => (cur ? { ...cur, title: nextTitle } : cur));
      ctx.onNodesChanged?.();
    },
    [ctx],
  );

  const handleRecordsChanged = useCallback(() => {
    ctx.onNodesChanged?.();
  }, [ctx]);

  const handleNavigate = useCallback(
    (targetId: string) => {
      ctx.onNavigateNode?.(targetId);
    },
    [ctx],
  );

  return (
    <div className={styles.card} data-inline-db-interactive="true">
      {status === "error" ? (
        <div className={styles.errorCard} role="status" data-testid="inline-db-error">
          <div className={styles.errorText}>
            <strong className={styles.errorTitle}>
              {linked ? "链接数据库视图不可用" : "内联数据库不可用"}
            </strong>
            <span className={styles.errorDesc}>{errMsg || "目标数据库已被删除或无权访问"}</span>
          </div>
          {editable && (
            <button
              type="button"
              className={styles.removeBtn}
              onClick={() => deleteNode()}
            >
              移除此块
            </button>
          )}
        </div>
      ) : status === "loading" || !meta || !ctx.token ? (
        <div className={styles.skeleton} aria-busy="true" aria-label="正在加载数据库视图">
          <div className={styles.skelHeader} />
          <div className={styles.skelRow} />
          <div className={styles.skelRow} />
        </div>
      ) : (
        <Suspense
          fallback={
            <div className={styles.skeleton} aria-busy="true" aria-label="正在加载数据库视图">
              <div className={styles.skelHeader} />
              <div className={styles.skelRow} />
              <div className={styles.skelRow} />
            </div>
          }
        >
          <LazyCollectionPane
            collectionId={collectionId}
            title={meta.title}
            onTitleChange={handleTitleChange}
            nodeProps={meta.props}
            token={ctx.token}
            inline
            linked={linked}
            initialView={viewType}
            onViewChange={handleViewChange}
            viewConfigOverride={
              linked && rawViewConfig && typeof rawViewConfig === "object"
                ? (rawViewConfig as CollectionViewsProps)
                : null
            }
            onViewConfigChange={linked ? handleViewConfigChange : undefined}
            onOpenFullCollection={handleNavigate}
            onOpenRecordFullPage={handleNavigate}
            onRecordsChanged={handleRecordsChanged}
          />
        </Suspense>
      )}
    </div>
  );
}
