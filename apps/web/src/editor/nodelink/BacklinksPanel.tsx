/**
 * 反向链接与结构化关系面板：谁引用、块级引用、同步嵌入或通过集合字段关联了当前文档，
 * 同时展示当前文档中待兑现的「未创建页」目标。
 */
import { useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { setPendingBlockFocus } from "./node-ref.ts";
import styles from "./BacklinksPanel.module.css";

interface Backlink {
  sourceNodeId: string;
  title: string;
  blockId: string;
  kind?: "references" | "block_ref" | "embeds" | "uncreated" | "rel_field";
  targetBlockId?: string | null;
  fieldName?: string | null;
  sourceType?: string;
  sourceParentId?: string | null;
  snippet: string;
  spaceId: string;
  updatedAt: string;
}

interface OutgoingUncreated {
  title: string;
  snippet: string;
}

function kindLabel(link: Backlink): string {
  switch (link.kind) {
    case "block_ref":
      return link.targetBlockId ? `块引用 #${link.targetBlockId.slice(-6)}` : "块引用";
    case "embeds":
      return "同步嵌入";
    case "rel_field":
      return link.fieldName ? `数据库关联 · ${link.fieldName}` : "数据库关联";
    case "uncreated":
      return "待建已绑定";
    default:
      return "页面双链";
  }
}

export function BacklinksPanel({
  nodeId,
  token,
  version,
  onOpenNode,
  onOpenGraph,
}: {
  nodeId: string;
  token: string;
  version: number;
  onOpenNode: (nodeId: string) => void;
  onOpenGraph?: () => void;
}) {
  const [links, setLinks] = useState<Backlink[]>([]);
  const [uncreatedOut, setUncreatedOut] = useState<OutgoingUncreated[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    setLinks([]);
    setUncreatedOut([]);
    setError(null);
    setState("idle");
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    setVisible(false);
  }, [nodeId]);

  useEffect(() => {
    if (visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const el = sentinelRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [nodeId, visible]);

  useEffect(() => {
    if (!visible) return;
    const mine = ++seq.current;
    setState("loading");
    const t = setTimeout(() => {
      Promise.all([
        callOp<{ backlinks: Backlink[] }>("node.backlinks", { nodeId, limit: 30 }, token),
        callOp<{
          edges: Array<{
            direction: "incoming" | "outgoing";
            kind: string;
            counterpartNodeId: string | null;
            counterpartTitle: string;
            snippet: string;
          }>;
        }>("node.edges", { nodeId, limit: 50 }, token).catch(() => ({ edges: [] })),
      ])
        .then(([backData, edgeData]) => {
          if (mine !== seq.current) return;
          setLinks(backData.backlinks);
          const pending = edgeData.edges
            .filter((e) => e.direction === "outgoing" && e.kind === "uncreated" && !e.counterpartNodeId)
            .map((e) => ({ title: e.counterpartTitle, snippet: e.snippet }));
          setUncreatedOut(pending);
          setState("idle");
          setError(null);
        })
        .catch((e: unknown) => {
          if (mine !== seq.current) return;
          setState("error");
          setError(e instanceof Error ? e.message : "读取反向链接失败");
        });
    }, version === 0 ? 0 : 120);
    return () => clearTimeout(t);
  }, [nodeId, token, version, visible]);

  if (!visible) {
    return <div ref={sentinelRef} aria-hidden="true" style={{ minHeight: 1 }} />;
  }

  if (state !== "error" && links.length === 0 && uncreatedOut.length === 0) {
    if (!onOpenGraph) return null;
    return (
      <section className={styles.panel} aria-label="反向链接">
        <div className={styles.headingRow}>
          <span className={styles.empty}>暂无反向链接</span>
          <button
            type="button"
            className={styles.graphBtn}
            data-testid="backlinks-open-graph"
            onClick={onOpenGraph}
          >
            在图谱中查看
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className={styles.panel} aria-label="反向链接">
      {links.length > 0 && (
        <>
          <div className={styles.headingRow}>
            <h2 className={styles.heading}>
              反向链接与关联关系
              <span className={styles.count}>{links.length}</span>
            </h2>
            {onOpenGraph && (
              <button
                type="button"
                className={styles.graphBtn}
                data-testid="backlinks-open-graph"
                onClick={onOpenGraph}
              >
                在图谱中查看
              </button>
            )}
          </div>
          {state === "error" && <p className={styles.empty}>{error}</p>}
          <ul className={styles.list}>
            {links.map((l, idx) => (
              <li key={`${l.sourceNodeId}:${l.blockId}:${l.kind ?? "ref"}:${idx}`}>
                <button
                  type="button"
                  className={styles.item}
                  onClick={() => {
                    if (l.blockId && l.sourceType !== "record") {
                      setPendingBlockFocus(l.sourceNodeId, l.blockId);
                    }
                    onOpenNode(l.sourceNodeId);
                  }}
                >
                  <span className={styles.topRow}>
                    <span className={styles.title}>{l.title || "未命名页面"}</span>
                    <span className={styles.kindBadge} data-kind={l.kind ?? "references"}>
                      {kindLabel(l)}
                    </span>
                  </span>
                  {l.snippet && <span className={styles.snippet}>{l.snippet}</span>}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {uncreatedOut.length > 0 && (
        <div className={styles.subSection}>
          <h3 className={styles.subHeading}>
            本文提及的未创建页面
            <span className={styles.count}>{uncreatedOut.length}</span>
          </h3>
          <ul className={styles.list}>
            {uncreatedOut.map((u, i) => (
              <li key={`uncreated-${u.title}-${i}`} className={styles.uncreatedRow}>
                <span className={styles.uncreatedTitle}>◌ {u.title}</span>
                <span className={styles.uncreatedHint}>点击正文虚线链接即可创建</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
