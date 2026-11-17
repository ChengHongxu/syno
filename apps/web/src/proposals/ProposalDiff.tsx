import { useState, useEffect } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./ProposalDiff.module.css";

interface Change {
  id: string;
  op: string;
  nodeId: string | null;
  status: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface Props {
  proposalId: string;
  token: string;
}

export default function ProposalDiff({ proposalId, token }: Props) {
  const [changes, setChanges] = useState<Change[]>([]);
  const [nodeTitle, setNodeTitle] = useState<string>("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    loadChanges();
  }, [proposalId, token]);

  async function loadChanges() {
    setLoading(true);
    try {
      // 直接通过 proposalId FK 过滤，无需时间窗口匹配
      const changeData = await callOp<{ changes: Change[] }>(
        "change.list",
        { proposalId, limit: 50 },
        token,
      );
      setChanges(changeData.changes);

      // 获取节点标题（取第一个有 nodeId 的变更）
      const withNode = changeData.changes.find((c) => c.nodeId);
      if (withNode?.nodeId) {
        try {
          const nodeData = await callOp<{ node: { title: string } }>(
            "node.get",
            { nodeId: withNode.nodeId, includeDoc: false },
            token,
          );
          setNodeTitle(nodeData.node.title);
        } catch {
          // 节点可能已被删除，静默忽略
        }
      }
    } catch (e) {
      console.error("Failed to load changes:", e);
    } finally {
      setLoading(false);
    }
  }

  if (loading) return <p className={styles.loading}>加载变更...</p>;
  if (changes.length === 0) return <p className={styles.empty}>无关联变更</p>;

  const change = changes[0];
  if (!change) return <p className={styles.empty}>无关联变更</p>;

  return (
    <div className={styles.container}>
      <h4 className={styles.title}>变更内容</h4>
      {nodeTitle && <p className={styles.nodeTitle}>文档：{nodeTitle}</p>}

      {change.op === "node.setBlocks" && change.payload.blocks ? (
        <BlocksDiff blocks={change.payload.blocks as Block[]} />
      ) : (
        <pre className={styles.rawPayload}>
          {JSON.stringify(change.payload, null, 2)}
        </pre>
      )}

      {changes.length > 1 && (
        <p className={styles.moreChanges}>
          共 {changes.length} 个变更，显示第一个
        </p>
      )}
    </div>
  );
}

interface Block {
  type: string;
  text?: string;
  checked?: boolean;
  level?: number;
  items?: Block[];
}

function BlocksDiff({ blocks }: { blocks: Block[] }) {
  return (
    <div className={styles.diff}>
      <div className={styles.diffHeader}>
        <span className={styles.diffLabel}>新内容预览</span>
        <span className={styles.diffCount}>{blocks.length} 个块</span>
      </div>
      <div className={styles.blockList}>
        {blocks.map((block, i) => (
          <div key={i} className={styles.block} data-type={block.type}>
            <span className={styles.blockType}>{block.type}</span>
            <span className={styles.blockContent}>
              {block.text ?? (block.checked !== undefined ? String(block.checked) : "(空)")}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

