import { useCallback, useEffect, useMemo, useState } from "react";
import { callOp } from "../lib/api.ts";
import { scrollToAndFlashBlock } from "../editor/nodelink/node-ref.ts";
import styles from "./NodePermissionsModal.module.css";

type Relation = "viewer" | "commenter" | "approver" | "editor" | "publisher" | "owner";
type BlockAclEffect = "deny_read" | "deny_write";

interface DirectNodeGrantItem {
  id: string;
  principalId: string;
  displayName: string;
  handle: string;
  kind: "human" | "agent" | "service";
  relation: Relation;
  expiresAt: string | null;
  grantedByName: string;
  createdAt: string;
}

interface InheritedNodeGrantItem {
  id: string;
  principalId: string;
  displayName: string;
  handle: string;
  kind: "human" | "agent" | "service";
  relation: Relation;
  sourceObject: string;
  sourceType: "workspace" | "space" | "node";
  sourceTitle: string;
}

interface BlockExceptionView {
  id: string;
  nodeId: string;
  blockId: string;
  blockPreview: string;
  blockMissing: boolean;
  subject: string;
  subjectLabel: string;
  subjectKind: "human" | "agent" | "service" | "wildcard";
  effect: BlockAclEffect;
  note: string | null;
  createdByName: string;
  createdAt: string;
}

interface NodePermissionsData {
  node: {
    id: string;
    title: string;
    type: string;
    spaceId: string;
    spaceName: string;
    parentId: string | null;
    reviewState: string;
  };
  viewerCanManage: boolean;
  viewerAllowedRelations: Relation[];
  directGrants: DirectNodeGrantItem[];
  inheritedGrants: InheritedNodeGrantItem[];
  candidatePrincipals: Array<{
    id: string;
    kind: "human" | "agent" | "service";
    handle: string;
    displayName: string;
  }>;
  docBlocks: Array<{ id: string; type: string; depth: number; preview: string }>;
  blockExceptions: BlockExceptionView[];
}

const RELATION_LABELS: Record<Relation, string> = {
  viewer: "只读查看（viewer）",
  commenter: "可评论（commenter）",
  approver: "提案审批（approver）",
  editor: "可编辑（editor）",
  publisher: "可发布（publisher）",
  owner: "所有者（owner）",
};

const SOURCE_TYPE_LABELS: Record<"workspace" | "space" | "node", string> = {
  workspace: "工作空间",
  space: "所属空间",
  node: "上级页面",
};

export interface NodePermissionsModalProps {
  token: string;
  nodeId: string;
  initialTab?: "node" | "blocks";
  embedded?: boolean;
  onClose: () => void;
  onOpenFullMatrix?: (objectRef: string) => void;
}

export function NodePermissionsModal({
  token,
  nodeId,
  initialTab = "node",
  embedded = false,
  onClose,
  onOpenFullMatrix,
}: NodePermissionsModalProps) {
  const [tab, setTab] = useState<"node" | "blocks">(initialTab);
  const [data, setData] = useState<NodePermissionsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 新增节点授权表单
  const [selectedPrincipalId, setSelectedPrincipalId] = useState("");
  const [selectedRelation, setSelectedRelation] = useState<Relation>("viewer");

  // 新增块例外表单
  const [selectedBlockId, setSelectedBlockId] = useState("");
  const [selectedSubject, setSelectedSubject] = useState("agent:*");
  const [selectedEffect, setSelectedEffect] = useState<BlockAclEffect>("deny_read");
  const [exceptionNote, setExceptionNote] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await callOp<NodePermissionsData>("node.permissions", { nodeId }, token);
      setData(res);
      setSelectedBlockId((prev) =>
        prev && res.docBlocks.some((b) => b.id === prev) ? prev : (res.docBlocks[0]?.id ?? ""),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载节点权限失败");
    } finally {
      setLoading(false);
    }
  }, [nodeId, token]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (embedded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [embedded, onClose]);

  const grantablePrincipals = useMemo(() => {
    if (!data) return [];
    return data.candidatePrincipals;
  }, [data]);

  const selectedPrincipal = useMemo(
    () => grantablePrincipals.find((p) => p.id === selectedPrincipalId) ?? null,
    [grantablePrincipals, selectedPrincipalId],
  );

  const availableRelationsForSubject = useMemo<Relation[]>(() => {
    if (!data) return [];
    return data.viewerAllowedRelations.filter((r) => {
      if (selectedPrincipal?.kind === "agent" && (r === "owner" || r === "approver")) {
        return false;
      }
      return true;
    });
  }, [data, selectedPrincipal]);

  useEffect(() => {
    if (availableRelationsForSubject.length > 0 && !availableRelationsForSubject.includes(selectedRelation)) {
      setSelectedRelation(availableRelationsForSubject[0]!);
    }
  }, [availableRelationsForSubject, selectedRelation]);

  async function handleAddNodeGrant(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedPrincipalId || busy) return;
    setBusy(true);
    setError(null);
    try {
      await callOp(
        "grant.create",
        {
          subject: `principal:${selectedPrincipalId}`,
          relation: selectedRelation,
          object: `node:${nodeId}`,
          replaceExisting: true,
        },
        token,
      );
      setSelectedPrincipalId("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "授予节点权限失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleChangeDirectRole(principalId: string, relation: Relation) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callOp(
        "grant.create",
        {
          subject: `principal:${principalId}`,
          relation,
          object: `node:${nodeId}`,
          replaceExisting: true,
        },
        token,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "调整角色失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleRevokeDirectGrant(grantId: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callOp("grant.revoke", { grantId }, token);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "撤销节点授权失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleAddBlockException(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedBlockId || !selectedSubject || busy) return;
    setBusy(true);
    setError(null);
    try {
      await callOp(
        "blockAcl.upsert",
        {
          nodeId,
          blockId: selectedBlockId,
          subject: selectedSubject,
          effect: selectedEffect,
          ...(exceptionNote.trim() ? { note: exceptionNote.trim() } : {}),
        },
        token,
      );
      setExceptionNote("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "设置块级权限例外失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveBlockException(ruleId: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await callOp("blockAcl.remove", { nodeId, ruleId }, token);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "移除块级例外失败");
    } finally {
      setBusy(false);
    }
  }

  const supportsBlocks = data?.node.type === "doc" || data?.node.type === "record";

  const form = (
    <>
        {!embedded && <header className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>节点权限 · {data?.node.title ?? "加载中…"}</h2>
            <p className={styles.subtitle}>
              {data?.node.spaceName ? `所属空间：${data.node.spaceName} · ` : ""}
              管理当前节点授权与块级权限例外表
            </p>
          </div>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="关闭节点权限面板">
            ×
          </button>
        </header>}

        <div className={styles.tabs} role="tablist" aria-label="节点权限维度">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "node"}
            data-active={tab === "node" || undefined}
            className={styles.tab}
            onClick={() => setTab("node")}
          >
            <span>页面与成员权限</span>
            {data && <span className={styles.badge}>{data.directGrants.length}</span>}
          </button>
          {supportsBlocks && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === "blocks"}
              data-active={tab === "blocks" || undefined}
              className={styles.tab}
              onClick={() => setTab("blocks")}
            >
              <span>块级权限例外表</span>
              {data && <span className={styles.badge}>{data.blockExceptions.length}</span>}
            </button>
          )}
        </div>

        <div className={styles.body}>
          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}

          {loading && !data && <div className={styles.emptyState}>正在读取节点权限与继承链…</div>}

          {data && tab === "node" && (
            <>
              <div className={styles.banner}>
                节点默认继承上级页面、所属空间与工作空间的权限；也可在下方为特定成员或 Agent 单独追加此节点的访问角色。
              </div>

              {data.viewerCanManage && (
                <form className={styles.formCard} onSubmit={(e) => void handleAddNodeGrant(e)}>
                  <div className={styles.sectionHeader}>
                    <h3 className={styles.sectionTitle}>添加此节点单独授权</h3>
                  </div>
                  <div className={styles.formRow}>
                    <select
                      className={styles.select}
                      aria-label="选择被授权成员或 Agent"
                      value={selectedPrincipalId}
                      onChange={(e) => setSelectedPrincipalId(e.target.value)}
                    >
                      <option value="">选择成员或 Agent…</option>
                      {grantablePrincipals.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.kind === "agent" ? `[Agent] ${p.displayName} (@${p.handle})` : `${p.displayName} (@${p.handle})`}
                        </option>
                      ))}
                    </select>
                    <select
                      className={styles.select}
                      aria-label="选择授予角色"
                      value={selectedRelation}
                      onChange={(e) => setSelectedRelation(e.target.value as Relation)}
                    >
                      {availableRelationsForSubject.map((r) => (
                        <option key={r} value={r}>
                          {RELATION_LABELS[r]}
                        </option>
                      ))}
                    </select>
                    <button
                      type="submit"
                      className={styles.primaryBtn}
                      disabled={!selectedPrincipalId || busy}
                    >
                      授予权限
                    </button>
                  </div>
                </form>
              )}

              <section className={styles.section}>
                <div className={styles.sectionHeader}>
                  <h3 className={styles.sectionTitle}>本节点直接授权</h3>
                  <span className={styles.sectionHint}>{data.directGrants.length} 项</span>
                </div>
                {data.directGrants.length === 0 ? (
                  <div className={styles.emptyState}>暂无本节点单独授权，当前完全沿用上级继承权限</div>
                ) : (
                  <ul className={styles.list}>
                    {data.directGrants.map((g) => {
                      const allowedRoles = data.viewerAllowedRelations.filter(
                        (r) => !(g.kind === "agent" && (r === "owner" || r === "approver")),
                      );
                      return (
                        <li key={g.id} className={styles.rowCard}>
                          <div className={styles.rowLeft}>
                            <div className={styles.rowTitleLine}>
                              <span className={styles.principalName}>{g.displayName}</span>
                              <span className={styles.principalHandle}>@{g.handle}</span>
                              {g.kind === "agent" && <span className={styles.agentPill}>Agent</span>}
                            </div>
                            <span className={styles.sourceMeta}>由 {g.grantedByName} 直接授予本节点</span>
                          </div>
                          <div className={styles.rowActions}>
                            {data.viewerCanManage ? (
                              <>
                                <select
                                  className={styles.select}
                                  aria-label={`修改 ${g.displayName} 的节点角色`}
                                  value={g.relation}
                                  disabled={busy}
                                  onChange={(e) =>
                                    void handleChangeDirectRole(g.principalId, e.target.value as Relation)
                                  }
                                >
                                  {allowedRoles.map((r) => (
                                    <option key={r} value={r}>
                                      {RELATION_LABELS[r]}
                                    </option>
                                  ))}
                                </select>
                                <button
                                  type="button"
                                  className={styles.dangerBtn}
                                  disabled={busy}
                                  onClick={() => void handleRevokeDirectGrant(g.id)}
                                >
                                  移除
                                </button>
                              </>
                            ) : (
                              <span className={styles.roleChip}>{RELATION_LABELS[g.relation]}</span>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section className={styles.section}>
                <div className={styles.sectionHeader}>
                  <h3 className={styles.sectionTitle}>上级继承权限</h3>
                  <span className={styles.sectionHint}>{data.inheritedGrants.length} 项</span>
                </div>
                {data.inheritedGrants.length === 0 ? (
                  <div className={styles.emptyState}>无上级继承记录</div>
                ) : (
                  <ul className={styles.list}>
                    {data.inheritedGrants.map((g) => (
                      <li key={g.id} className={styles.rowCard}>
                        <div className={styles.rowLeft}>
                          <div className={styles.rowTitleLine}>
                            <span className={styles.principalName}>{g.displayName}</span>
                            <span className={styles.principalHandle}>@{g.handle}</span>
                            {g.kind === "agent" && <span className={styles.agentPill}>Agent</span>}
                          </div>
                          <span className={styles.sourceMeta}>
                            继承自{SOURCE_TYPE_LABELS[g.sourceType]}「{g.sourceTitle}」
                          </span>
                        </div>
                        <div className={styles.rowActions}>
                          <span className={styles.roleChip}>{RELATION_LABELS[g.relation]}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}

          {data && tab === "blocks" && supportsBlocks && (
            <>
              <div className={styles.banner}>
                块级权限遵循「仅存例外」原则：所有块默认继承当前页面权限；仅当某段机密内容需对特定 Agent / 成员隐藏，或某段核心条款禁止被修改时，在此添加块级例外规则。
              </div>

              {data.viewerCanManage && (
                <form className={styles.formCard} onSubmit={(e) => void handleAddBlockException(e)}>
                  <div className={styles.sectionHeader}>
                    <h3 className={styles.sectionTitle}>新增块级权限例外</h3>
                  </div>
                  <div className={styles.fieldGroup}>
                    <label className={styles.fieldLabel}>目标内容块</label>
                    <select
                      className={styles.select}
                      aria-label="选择要设置权限例外的块"
                      value={selectedBlockId}
                      onChange={(e) => setSelectedBlockId(e.target.value)}
                    >
                      {data.docBlocks.length === 0 && <option value="">当前文档暂无内容块</option>}
                      {data.docBlocks.map((b) => (
                        <option key={b.id} value={b.id}>
                          {"　".repeat(Math.min(b.depth, 3))}
                          {b.preview} (#{b.id.slice(-6)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className={styles.formStack}>
                    <div className={styles.fieldGroup}>
                      <label className={styles.fieldLabel}>受限主体</label>
                      <select
                        className={styles.select}
                        aria-label="选择块级例外的受限主体"
                        value={selectedSubject}
                        onChange={(e) => setSelectedSubject(e.target.value)}
                      >
                        <option value="agent:*">全部 Agent（agent:*）</option>
                        <option value="public:*">公开分享访客（public:*）</option>
                        {grantablePrincipals.map((p) => (
                          <option key={p.id} value={`principal:${p.id}`}>
                            {p.kind === "agent"
                              ? `[Agent] ${p.displayName} (@${p.handle})`
                              : `${p.displayName} (@${p.handle})`}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className={styles.fieldGroup}>
                      <label className={styles.fieldLabel}>例外限制效果</label>
                      <select
                        className={styles.select}
                        aria-label="选择块级例外效果"
                        value={selectedEffect}
                        onChange={(e) => setSelectedEffect(e.target.value as BlockAclEffect)}
                      >
                        <option value="deny_read">禁止读取（对目标隐藏该块）</option>
                        <option value="deny_write">禁止修改（只读锁定该块）</option>
                      </select>
                    </div>
                  </div>
                  <div className={styles.formRow}>
                    <input
                      className={styles.input}
                      style={{ gridColumn: "1 / 3" }}
                      placeholder="可选备注（例如：薪酬条款不对外部整理 Agent 开放）"
                      aria-label="块例外备注说明"
                      value={exceptionNote}
                      onChange={(e) => setExceptionNote(e.target.value)}
                    />
                    <button
                      type="submit"
                      className={styles.primaryBtn}
                      disabled={!selectedBlockId || busy}
                    >
                      + 添加例外
                    </button>
                  </div>
                </form>
              )}

              <section className={styles.section}>
                <div className={styles.sectionHeader}>
                  <h3 className={styles.sectionTitle}>当前块级例外表</h3>
                  <span className={styles.sectionHint}>{data.blockExceptions.length} 条例外</span>
                </div>
                {data.blockExceptions.length === 0 ? (
                  <div className={styles.emptyState}>
                    当前文档无块级权限例外，所有块均沿用本页面继承权限
                  </div>
                ) : (
                  <ul className={styles.list}>
                    {data.blockExceptions.map((rule) => (
                      <li key={rule.id} className={styles.rowCard}>
                        <div className={styles.rowLeft}>
                          <div className={styles.rowTitleLine}>
                            <span className={styles.effectChip} data-effect={rule.effect}>
                              {rule.effect === "deny_read" ? "禁止读取" : "禁止修改"}
                            </span>
                            <span className={styles.principalName}>{rule.subjectLabel}</span>
                            <button
                              type="button"
                              className={styles.blockAnchorBtn}
                              title="在正文中定位并闪烁高亮此块"
                              onClick={() => {
                                scrollToAndFlashBlock(document.body, rule.blockId);
                              }}
                            >
                              #{rule.blockId.slice(-6)}
                            </button>
                          </div>
                          <span className={styles.sourceMeta}>
                            目标块：{rule.blockPreview}
                            {rule.blockMissing ? "（原块已删除）" : ""}
                          </span>
                          {rule.note && <span className={styles.sourceMeta}>备注：{rule.note}</span>}
                        </div>
                        {data.viewerCanManage && (
                          <div className={styles.rowActions}>
                            <button
                              type="button"
                              className={styles.dangerBtn}
                              disabled={busy}
                              onClick={() => void handleRemoveBlockException(rule.id)}
                            >
                              移除
                            </button>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>

        <footer className={styles.footer}>
          <span className={styles.sectionHint}>按 Esc 关闭面板</span>
          {onOpenFullMatrix && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => {
                onClose();
                onOpenFullMatrix(`node:${nodeId}`);
              }}
            >
              打开全局授权矩阵 ↗
            </button>
          )}
        </footer>
    </>
  );
  if (embedded) return <section role="tabpanel" aria-label="权限">{form}</section>;
  return (
    <>
      <div className={styles.backdrop} onClick={onClose} aria-hidden />
      <aside className={styles.drawer} role="dialog" aria-modal="true" aria-label="节点权限与块级例外">
        {form}
      </aside>
    </>
  );
}
