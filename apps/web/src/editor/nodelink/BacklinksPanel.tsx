/**
 * 反向链接面板：谁引用了当前文档。
 *
 * 数据来自 node.backlinks（索引由 node.setBlocks 维护），这里不扫正文。
 * 刷新时机：`version` 变化后防抖 1.5s —— 用户在别处编辑时正文会不断落库，
 * 每次都打一次接口没有意义，而引用关系的变化本来就不需要秒级可见。
 */
import { useEffect, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import styles from "./BacklinksPanel.module.css";

interface Backlink {
  sourceNodeId: string;
  title: string;
  blockId: string;
  snippet: string;
  spaceId: string;
  updatedAt: string;
}

export function BacklinksPanel({
  nodeId,
  token,
  version,
  onOpenNode,
}: {
  nodeId: string;
  token: string;
  /** 正文落库版号；变化后重新拉取 */
  version: number;
  onOpenNode: (nodeId: string) => void;
}) {
  const [links, setLinks] = useState<Backlink[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    const mine = ++seq.current;
    setState("loading");
    const t = setTimeout(() => {
      callOp<{ backlinks: Backlink[] }>("node.backlinks", { nodeId, limit: 30 }, token)
        .then((data) => {
          if (mine !== seq.current) return;
          setLinks(data.backlinks);
          setState("idle");
          setError(null);
        })
        .catch((e: unknown) => {
          if (mine !== seq.current) return;
          setState("error");
          setError(e instanceof Error ? e.message : "读取反向链接失败");
        });
    }, version === 0 ? 0 : 1500);
    return () => clearTimeout(t);
  }, [nodeId, token, version]);

  // 一篇没有任何人引用的文档，面板不占版面
  if (state !== "error" && links.length === 0) return null;

  return (
    <section className={styles.panel} aria-label="反向链接">
      <h2 className={styles.heading}>
        反向链接
        <span className={styles.count}>{links.length}</span>
      </h2>
      {state === "error" && <p className={styles.empty}>{error}</p>}
      <ul className={styles.list}>
        {links.map((l) => (
          <li key={`${l.sourceNodeId}:${l.blockId}`}>
            <button type="button" className={styles.item} onClick={() => onOpenNode(l.sourceNodeId)}>
              <span className={styles.title}>{l.title || "未命名页面"}</span>
              {l.snippet && <span className={styles.snippet}>{l.snippet}</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
