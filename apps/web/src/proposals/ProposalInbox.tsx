import { useState, useEffect } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./ProposalInbox.module.css";
import ProposalDiff, { type ChangeDescription } from "./ProposalDiff.tsx";
import { XIcon } from "../components/icons.tsx";

interface Proposal {
  id: string;
  sessionId: string | null;
  authorId: string;
  authorName: string;
  title: string;
  rationale: string | null;
  riskClass: number;
  status: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  changes: ChangeDescription[];
}

interface Props {
  token: string;
  onClose: () => void;
}

export default function ProposalInbox({ token, onClose }: Props) {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [selected, setSelected] = useState<Proposal | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState(false);
  /** 批准后的提示（如触发信任阶梯升级） */
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    loadProposals();
  }, [token]);

  async function loadProposals() {
    setLoading(true);
    setError(null);
    try {
      const data = await callOp<{ proposals: Proposal[] }>(
        "proposal.list",
        { status: "open", limit: 50 },
        token,
      );
      setProposals(data.proposals);
      setSelected((prev) => {
        if (prev) {
          const match = data.proposals.find((p) => p.id === prev.id);
          if (match) return match;
        }
        return data.proposals[0] ?? null;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }

  async function approveProposal(proposalId: string) {
    if (!window.confirm("确认批准此提案？")) return;
    setActionLoading(true);
    try {
      const author = proposals.find((p) => p.id === proposalId)?.authorName ?? "该 Agent";
      const res = await callOp<{
        appliedCount: number;
        promoted: { from: number; to: number; approvals: number } | null;
      }>("proposal.approve", { proposalId }, token);
      setNotice(
        res.promoted
          ? `已批准。${author} 累计获批 ${res.promoted.approvals} 次，信任等级自动从 L${res.promoted.from} 升到 L${res.promoted.to}，此后 L2 操作免审批（可在 Agent 页一键降级）。`
          : null,
      );
      await loadProposals();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  async function rejectProposal(proposalId: string) {
    const reason = window.prompt("驳回理由（可选，会回传给 Agent 供其修改后重提）：");
    if (reason === null) return;
    setActionLoading(true);
    try {
      await callOp("proposal.reject", { proposalId, reason: reason || undefined }, token);
      setNotice(null);
      await loadProposals();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setActionLoading(false);
    }
  }

  if (loading) {
    return (
      <div className={styles.container}>
        <header className={styles.header}>
          <h2>收件箱</h2>
          <button className={styles.closeBtn} onClick={onClose} aria-label="关闭" type="button"><XIcon /></button>
        </header>
        <p className={styles.loading}>加载中…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.container}>
        <header className={styles.header}>
          <h2>收件箱</h2>
          <button className={styles.closeBtn} onClick={onClose} aria-label="关闭" type="button"><XIcon /></button>
        </header>
        <p className={styles.error}>{error}</p>
        <button onClick={loadProposals}>重试</button>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <h2>收件箱</h2>
        <span className={styles.badge}>{proposals.length}</span>
        <button className={styles.closeBtn} onClick={onClose} aria-label="关闭" type="button"><XIcon /></button>
      </header>

      {notice && (
        <div className={styles.notice} role="status">
          <span>{notice}</span>
          <button className={styles.noticeClose} onClick={() => setNotice(null)} aria-label="关闭提示" type="button"><XIcon /></button>
        </div>
      )}

      {proposals.length === 0 ? (
        <p className={styles.empty}>暂无待审批提案</p>
      ) : (
        <div className={styles.layout}>
          <ul className={styles.list}>
            {proposals.map((p) => (
              <li
                key={p.id}
                className={styles.item}
                data-selected={selected?.id === p.id || undefined}
                onClick={() => setSelected(p)}
              >
                <div className={styles.itemHeader}>
                  <h3 className={styles.itemTitle}>{p.title}</h3>
                  <span className={styles.risk} data-level={p.riskClass}>
                    L{p.riskClass}
                  </span>
                </div>
                {p.rationale && <p className={styles.rationale}>{p.rationale}</p>}
                <p className={styles.time}>{p.authorName} · {relativeTime(p.createdAt)}</p>
              </li>
            ))}
          </ul>

          {selected && (
            <div className={styles.detail}>
              <h3>{selected.title}</h3>
              <dl className={styles.meta}>
                <dt>风险等级</dt>
                <dd>L{selected.riskClass}</dd>
                <dt>提交人</dt>
                <dd>{selected.authorName}</dd>
                <dt>提交时间</dt>
                <dd>{new Date(selected.createdAt).toLocaleString("zh-CN")}</dd>
                {selected.rationale && (
                  <>
                    <dt>理由</dt>
                    <dd>{selected.rationale}</dd>
                  </>
                )}
              </dl>

              <ProposalDiff changes={selected.changes} />

              <div className={styles.actions}>
                <button
                  className={styles.approveBtn}
                  onClick={() => approveProposal(selected.id)}
                  disabled={actionLoading}
                >
                  批准
                </button>
                <button
                  className={styles.rejectBtn}
                  onClick={() => rejectProposal(selected.id)}
                  disabled={actionLoading}
                >
                  拒绝
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}
