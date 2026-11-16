import { useState, useEffect } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./ProposalDiff.module.css";

interface Change {
  id: string;
  op: string;
  nodeId: string | null;
  payload: Record<string, unknown>;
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
      // 先获取提案详情
      const proposalData = await callOp<{ proposals: Array<{ id: string; createdAt: string; workspaceId: string }> }>(
        "proposal.list",
        { status: "open", limit: 50 },
        token,
      );
      const proposal = proposalData.proposals.find((p) => p.id === proposalId);
      if (!proposal) throw new Error("Proposal not found");

      // 获取关联的变更记录（通过时间窗口匹配）
      const changeData = await callOp<{ changes: Change[] }>(
        "change.list",
        { limit: 100 },
        token,
      );

      // 过滤出 pending_approval 且时间接近的变更
      const proposalTime = new Date(proposal.createdAt).getTime();
      const relatedChanges = changeData.changes.filter((c) => {
        const changeTime = new Date((c as any).createdAt).getTime();
        return (
          (c as any).status === "pending_approval" &&
          Math.abs(changeTime - proposalTime) < 2000
        );
      });

      setChanges(relatedChanges);

      // 获取节点标题
      if (relatedChanges[0]?.nodeId) {
        const nodeData = await callOp<{ node: { title: string } }>(
          "node.get",
          { nodeId: relatedChanges[0].nodeId, includeDoc: false },
          token,
        );
        setNodeTitle(nodeData.node.title);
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

  if (!change) {
    return (
      <div className={styles.container}>
        <h4 className={styles.title}>变更内容</h4>
        <p className={styles.empty}>无变更内容</p>
      </div>
    );
  }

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
              {block.text || block.checked !== undefined ? String(block.checked) : "(空)"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
