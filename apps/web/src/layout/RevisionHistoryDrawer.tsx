import { Button, EmptyState } from "@syno/ui";
import { formatRelativeTimeZh } from "../lib/page-identity.ts";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { callOp } from "../lib/api.ts";
import { HistoryIcon, XIcon } from "../components/icons.tsx";
import styles from "./RevisionHistoryDrawer.module.css";
import { DocumentPanel } from "./DocumentPanel.tsx";

interface RevisionSummary {
  id: string;
  title: string;
  authorId: string | null;
  authorName: string | null;
  reason: string;
  createdAt: string;
  blockCount: number;
  previewText: string;
}

interface PreviewBlock {
  id: string;
  type: string;
  content?: Array<{ type?: string; text?: string; latex?: string }>;
  props?: Record<string, unknown>;
  children?: string[];
}

interface PreviewBlockTree {
  root?: string[];
  blocks?: Record<string, PreviewBlock>;
}

interface RevisionDetail {
  id: string;
  nodeId: string;
  title: string;
  doc: PreviewBlockTree | null;
  props: Record<string, unknown>;
  authorId: string | null;
  authorName: string | null;
  reason: string;
  createdAt: string;
}

interface Props {
  narrow: boolean;
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
  onRestored: (node: { id: string; title: string; updatedAt?: string }) => void;
  onClose: () => void;
}

const REASON_LABELS: Record<string, string> = {
  auto: "自动保存",
  manual: "手动快照",
  pre_restore: "恢复前备份",
  restore: "已恢复",
};

function formatDateTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function blockPlainText(block: PreviewBlock): string {
  if (!Array.isArray(block.content)) return "";
  return block.content
    .map((span) => {
      if (typeof span?.text === "string") return span.text;
      if (span?.type === "inlineMath" && typeof span.latex === "string") return `$${span.latex}$`;
      return "";
    })
    .join("");
}

function renderPreviewBlock(
  tree: PreviewBlockTree,
  blockId: string,
  depth = 0,
): ReactNode {
  if (depth > 6) return null;
  const b = tree.blocks?.[blockId];
  if (!b) return null;
  const text = blockPlainText(b);
  const childNodes = (b.children ?? []).map((cid) => (
    <div key={cid}>{renderPreviewBlock(tree, cid, depth + 1)}</div>
  ));

  switch (b.type) {
    case "heading": {
      const level = Number(b.props?.["level"] ?? 1);
      const cls = level === 1 ? styles.prevH1 : level === 2 ? styles.prevH2 : styles.prevH3;
      return <div className={cls}>{text || "（空标题）"}</div>;
    }
    case "paragraph":
      return <p className={styles.prevP}>{text || " "}</p>;
    case "quote":
    case "blockquote":
      return (
        <blockquote className={styles.prevQuote}>
          {text}
          {childNodes}
        </blockquote>
      );
    case "code":
    case "codeBlock":
      return <pre className={styles.prevCode}>{text}</pre>;
    case "divider":
      return <hr className={styles.prevHr} />;
    case "columnList":
      return (
        <div className={styles.prevCols}>
          {(b.children ?? []).map((cid) => (
            <div key={cid} className={styles.prevCol}>
              {renderPreviewBlock(tree, cid, depth + 1)}
            </div>
          ))}
        </div>
      );
    case "column":
      return <>{childNodes}</>;
    case "mathBlock":
      return (
        <div className={styles.prevCard}>
          公式：{String(b.props?.["latex"] ?? "") || "（空公式）"}
        </div>
      );
    case "bookmark":
      return (
        <div className={styles.prevCard}>
          书签：{String(b.props?.["title"] || b.props?.["url"] || "")}
        </div>
      );
    case "fileBlock":
      return (
        <div className={styles.prevCard}>
          附件：{String(b.props?.["name"] || b.props?.["fileId"] || "未命名附件")}
        </div>
      );
    case "subpage":
      return (
        <div className={styles.prevCard}>
          子页面：{String(b.props?.["title"] || "未命名子页面")}
        </div>
      );
    case "toggle": {
      const summary = typeof b.props?.["summary"] === "string" && b.props["summary"].trim()
        ? b.props["summary"]
        : text || "折叠块";
      return (
        <div className={styles.prevCard}>
          <div>▸ {summary}</div>
          {childNodes}
        </div>
      );
    }
    default:
      return (
        <div>
          {text && <p className={styles.prevP}>{text}</p>}
          {childNodes}
        </div>
      );
  }
}

/**
 * 右侧页面历史版本抽屉（N6-B，按需懒加载）：
 * 支持手动保存快照、历史版本列表、只读内容预览与一键恢复。
 */
export default function RevisionHistoryDrawer({
  narrow,
  token,
  nodeId,
  nodeTitle,
  onRestored,
  onClose,
}: Props) {
  const [revisions, setRevisions] = useState<RevisionSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RevisionDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [labelDraft, setLabelDraft] = useState("");
  const [creating, setCreating] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [banner, setBanner] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const loadList = useCallback(
    async (preferId?: string | null) => {
      if (!nodeId) {
        setRevisions([]);
        setSelectedId(null);
        setDetail(null);
        return;
      }
      setLoadingList(true);
      try {
        const res = await callOp<{ revisions: RevisionSummary[] }>(
          "node.listRevisions",
          { nodeId, limit: 50 },
          token,
        );
        setRevisions(res.revisions);
        setSelectedId((cur) => {
          if (preferId && res.revisions.some((r) => r.id === preferId)) return preferId;
          if (cur && res.revisions.some((r) => r.id === cur)) return cur;
          return res.revisions[0]?.id ?? null;
        });
      } catch (err) {
        setBanner({
          kind: "err",
          text: err instanceof Error ? err.message : "加载历史版本失败",
        });
      } finally {
        setLoadingList(false);
      }
    },
    [nodeId, token],
  );

  useEffect(() => {
    setBanner(null);
    setConfirmRestore(false);
    void loadList(null);
  }, [loadList]);

  useEffect(() => {
    if (!nodeId || !selectedId) {
      setDetail(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setConfirmRestore(false);
    callOp<{ revision: RevisionDetail }>(
      "node.getRevision",
      { nodeId, revisionId: selectedId },
      token,
    )
      .then((res) => {
        if (!cancelled) setDetail(res.revision);
      })
      .catch((err) => {
        if (!cancelled) {
          setDetail(null);
          setBanner({
            kind: "err",
            text: err instanceof Error ? err.message : "读取版本详情失败",
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeId, selectedId, token]);

  const handleCreateSnapshot = async () => {
    if (!nodeId || creating) return;
    setCreating(true);
    setBanner(null);
    try {
      const trimmed = labelDraft.trim();
      const res = await callOp<{ revision: RevisionSummary }>(
        "node.createRevision",
        {
          nodeId,
          ...(trimmed ? { label: trimmed } : {}),
        },
        token,
      );
      setLabelDraft("");
      setBanner({ kind: "ok", text: "已保存当前版本快照" });
      await loadList(res.revision.id);
    } catch (err) {
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "保存快照失败",
      });
    } finally {
      setCreating(false);
    }
  };

  const handleRestore = async () => {
    if (!nodeId || !selectedId || restoring) return;
    setRestoring(true);
    setBanner(null);
    try {
      const res = await callOp<{
        node: { id: string; title: string; updatedAt?: string };
        restoreRevisionId: string;
      }>(
        "node.restoreRevision",
        { nodeId, revisionId: selectedId },
        token,
      );
      setConfirmRestore(false);
      setBanner({ kind: "ok", text: "已恢复到所选版本，并保留恢复前备份" });
      onRestored(res.node);
      await loadList(res.restoreRevisionId);
    } catch (err) {
      setBanner({
        kind: "err",
        text: err instanceof Error ? err.message : "恢复历史版本失败",
      });
    } finally {
      setRestoring(false);
    }
  };

  const customLabel =
    detail && typeof detail.props?.["_revisionLabel"] === "string"
      ? detail.props["_revisionLabel"]
      : "";

  return (
    <DocumentPanel narrow={narrow} onClose={onClose}
      className={styles.panel}
      aria-label="页面历史版本"
      data-testid="revision-history-drawer"
    >
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <HistoryIcon size={16} />
          <span>页面历史</span>
        </div>
        <button
          type="button"
          className={styles.closeBtn}
          onClick={onClose}
          title="关闭页面历史"
          aria-label="关闭页面历史"
        >
          <XIcon size={16} />
        </button>
      </div>

      {nodeId && (
        <form
          className={styles.createBar}
          onSubmit={(e) => {
            e.preventDefault();
            void handleCreateSnapshot();
          }}
        >
          <input
            type="text"
            className={styles.labelInput}
            data-testid="revision-label-input"
            value={labelDraft}
            onChange={(e) => setLabelDraft(e.target.value)}
            placeholder="快照备注（可选）"
            aria-label="版本快照备注"
          />
          <Button
            type="submit"
            variant="primary"
            data-testid="revision-create-btn"
            disabled={creating}
          >
            {creating ? "保存中…" : "保存快照"}
          </Button>
        </form>
      )}

      {banner && (
        <div
          className={banner.kind === "ok" ? styles.bannerOk : styles.bannerErr}
          role={banner.kind === "err" ? "alert" : "status"}
        >
          {banner.text}
        </div>
      )}

      {!nodeId ? (
        <EmptyState>请先打开一篇文档。</EmptyState>
      ) : (
        <div className={styles.split}>
          <div className={styles.listWrap} data-testid="revision-list">
            {loadingList && revisions.length === 0 ? (
              <div className={styles.empty}>正在加载历史版本…</div>
            ) : revisions.length === 0 ? (
              <EmptyState>
                「{nodeTitle || "当前页面"}」还没有历史快照，点击上方「保存快照」即可留档。
              </EmptyState>
            ) : (
              <ul className={styles.revisionList}>{revisions.map((rev) => {
                const isSelected = rev.id === selectedId;
                const reasonText = REASON_LABELS[rev.reason] ?? rev.reason;
                const badgeCls =
                  rev.reason === "manual"
                    ? `${styles.reasonBadge} ${styles.reasonManual}`
                    : rev.reason === "restore"
                      ? `${styles.reasonBadge} ${styles.reasonRestore}`
                      : styles.reasonBadge;
                return (
                  <li key={rev.id} className={styles.revisionRow} data-testid="revision-item">
                  <button
                    type="button"
                    className={styles.revItem}
                    data-revision-id={rev.id}
                    title={`${formatDateTime(rev.createdAt)} · ${rev.authorName || "系统"} · ${rev.blockCount} 个块 · ${rev.previewText || rev.title}`}
                    data-reason={rev.reason}
                    data-active={isSelected ? "true" : undefined}
                    onClick={() => setSelectedId(rev.id)}
                  >
                    <div className={styles.revTop}>
                      <span className={styles.revTime} title={formatDateTime(rev.createdAt)}>{formatRelativeTimeZh(rev.createdAt)}</span>
                      <span className={badgeCls}>{reasonText}</span>
                    </div>
                    <div className={styles.revMeta}>
                      {rev.authorName || "系统"} · {rev.blockCount} 个块
                    </div>
                    <div className={styles.revSnippet}>
                      {rev.previewText || rev.title || "（空正文）"}
                    </div>
                  </button>
                  </li>
                );
              })}</ul>
            )}
          </div>

          <div className={styles.previewWrap} data-testid="revision-preview">
            {loadingDetail ? (
              <div className={styles.empty}>正在加载版本预览…</div>
            ) : !detail ? (
              <EmptyState>选择上方任意版本查看内容预览。</EmptyState>
            ) : (
              <>
                <div className={styles.previewHead}>
                  <h4 className={styles.previewTitle}>{detail.title || "无标题"}</h4>
                  <div className={styles.previewSub}>
                    {formatRelativeTimeZh(detail.createdAt)} · {detail.authorName || "系统"}
                    {customLabel ? ` · 备注：${customLabel}` : ""}
                  </div>
                </div>
                <div className={styles.previewBody} data-testid="revision-preview-body">
                  {detail.doc && Array.isArray(detail.doc.root) && detail.doc.root.length > 0 ? (
                    detail.doc.root.map((rid) => (
                      <div key={rid}>{renderPreviewBlock(detail.doc!, rid, 0)}</div>
                    ))
                  ) : (
                    <EmptyState>该版本正文为空。</EmptyState>
                  )}
                </div>
                <div className={styles.previewFooter}>
                  {!confirmRestore ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="lg"
                      className={styles.restoreBtn}
                      data-testid="revision-restore-btn"
                      onClick={() => setConfirmRestore(true)}
                    >
                      恢复此版本
                    </Button>
                  ) : (
                    <div className={styles.confirmBox}>
                      <p className={styles.confirmText}>
                        确定恢复到此版本？当前正文会自动保存为「恢复前备份」。
                      </p>
                      <div className={styles.confirmActions}>
                        <button
                          type="button"
                          className={styles.cancelBtn}
                          disabled={restoring}
                          onClick={() => setConfirmRestore(false)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className={styles.confirmBtn}
                          data-testid="revision-restore-confirm"
                          disabled={restoring}
                          onClick={() => void handleRestore()}
                        >
                          {restoring ? "恢复中…" : "确认恢复"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </DocumentPanel>
  );
}
