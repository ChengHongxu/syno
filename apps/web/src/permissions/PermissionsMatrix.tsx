import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./PermissionsMatrix.module.css";

type Relation = "viewer" | "commenter" | "approver" | "editor" | "publisher" | "owner";
type TargetType = "workspace" | "space" | "node";
type ActionDecision = "allow" | "propose" | "deny";

interface MatrixPrincipal {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  ownerId: string | null;
  ownerName: string | null;
  agentKind: string | null;
  trustLevel: number;
  status: string;
}

interface MatrixResource {
  object: string;
  type: TargetType;
  id: string;
  nodeType: string | null;
  title: string;
  parentObject: string | null;
  spaceId: string | null;
  depth: number;
  reviewState: string | null;
  viewerCanManage: boolean;
  viewerAllowedRelations: Relation[];
  explicitGrantCount: number;
}

interface InheritedSourceInfo {
  object: string;
  type: TargetType;
  title: string;
  relation: Relation;
}

interface MatrixCellSummary {
  directRelations: Relation[];
  directPrimary: Relation | null;
  directExpiresAt: string | null;
  effectiveRelations: Relation[];
  primaryRelation: Relation | null;
  source: "direct" | "inherited" | "both" | "none";
  inheritedFrom: InheritedSourceInfo | null;
  statusBlocked: boolean;
}

interface GrantMatrixData {
  workspace: { id: string; name: string; slug: string };
  viewer: { principalId: string; kind: "human" | "agent" | "service" };
  principals: MatrixPrincipal[];
  resources: MatrixResource[];
  cells: Record<string, Record<string, MatrixCellSummary>>;
}

interface GrantTuple {
  id: string;
  subject: string;
  relation: Relation;
  object: string;
  expiresAt: string | null;
  grantedBy: string;
  grantedByName: string;
  createdAt: string;
}

interface InheritanceStep {
  object: string;
  type: TargetType;
  id: string;
  nodeType: string | null;
  title: string;
  reviewState: string | null;
  isTarget: boolean;
  grants: GrantTuple[];
  primaryGrantRelation: Relation | null;
  contributesEffective: boolean;
}

interface ActionCapability {
  key: string;
  label: string;
  opsHint: string;
  requiredRelation: Relation;
  humanOnly: boolean;
  decision: ActionDecision;
  reason: string;
}

interface GrantExplainData {
  principal: MatrixPrincipal;
  resource: {
    object: string;
    type: TargetType;
    id: string;
    nodeType: string | null;
    title: string;
    reviewState: string | null;
  };
  cell: MatrixCellSummary;
  chain: InheritanceStep[];
  actions: ActionCapability[];
  manageability: {
    canManage: boolean;
    allowedRelations: Relation[];
    disabledReason: string | null;
  };
}

export interface PermissionsMatrixProps {
  token: string;
  initialObject?: string | null;
  initialPrincipalId?: string | null;
  onClose: () => void;
  onNavigateNode?: (nodeId: string) => void;
  onPermissionsChanged?: () => void;
  embedded?: boolean;
}

const RELATION_LABEL: Record<Relation, string> = {
  viewer: "只读",
  commenter: "评论",
  approver: "审批者",
  editor: "编辑",
  publisher: "发布",
  owner: "所有者",
};

const ROLE_ORDER: readonly Relation[] = [
  "viewer",
  "commenter",
  "approver",
  "editor",
  "publisher",
  "owner",
];

const EXPIRY_OPTIONS: readonly { label: string; hours: number | undefined }[] = [
  { label: "永久有效", hours: undefined },
  { label: "24 小时", hours: 24 },
  { label: "7 天", hours: 168 },
  { label: "30 天", hours: 720 },
];

const DECISION_LABEL: Record<ActionDecision, string> = {
  allow: "直接执行",
  propose: "经提案审批",
  deny: "禁止",
};

const SCOPE_LABEL: Record<TargetType, string> = {
  workspace: "工作空间",
  space: "空间",
  node: "节点",
};

export default function PermissionsMatrix({
  token,
  initialObject = null,
  initialPrincipalId = null,
  onClose,
  onNavigateNode,
  onPermissionsChanged,
  embedded = false,
}: PermissionsMatrixProps) {
  const [matrix, setMatrix] = useState<GrantMatrixData | null>(null);
  const [loading, setLoading] = useState(true);
  const [principalFilter, setPrincipalFilter] = useState<"all" | "agent" | "human">("all");
  const [resourceQuery, setResourceQuery] = useState("");
  const [onlyExplicit, setOnlyExplicit] = useState(false);
  const [collapsedObjects, setCollapsedObjects] = useState<Set<string>>(new Set());

  const [selectedObject, setSelectedObject] = useState<string | null>(initialObject);
  const [selectedPrincipalId, setSelectedPrincipalId] = useState<string | null>(initialPrincipalId);
  const [mobilePane, setMobilePane] = useState<"matrix" | "inspector">("matrix");

  const [explain, setExplain] = useState<GrantExplainData | null>(null);
  const [explainLoading, setExplainLoading] = useState(false);

  // 待二次确认的权限变更：kind = 'set'（设置显式角色）或 'clear'（移除本级全部显式授权）
  const [expiryHours, setExpiryHours] = useState<number | undefined>(undefined);
  const [pendingMutation, setPendingMutation] = useState<
    | { kind: "set"; relation: Relation }
    | { kind: "clear" }
    | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);

  const cellRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const loadMatrix = useCallback(
    async (focusObj?: string | null) => {
      try {
        const data = await callOp<GrantMatrixData>(
          "grant.matrix",
          {
            ...(focusObj ? { focusObject: focusObj } : {}),
          },
          token,
        );
        setMatrix(data);
        setSelectedObject((prev) => {
          if (prev && data.resources.some((r) => r.object === prev)) return prev;
          if (focusObj && data.resources.some((r) => r.object === focusObj)) return focusObj;
          const firstSpace = data.resources.find((r) => r.type === "space");
          return firstSpace?.object ?? data.resources[0]?.object ?? null;
        });
        setSelectedPrincipalId((prev) => {
          if (prev && data.principals.some((p) => p.id === prev)) return prev;
          const firstAgent = data.principals.find((p) => p.kind === "agent");
          return firstAgent?.id ?? data.principals[0]?.id ?? null;
        });
      } catch (err) {
        setToast({ text: err instanceof Error ? err.message : "加载权限矩阵失败", error: true });
      } finally {
        setLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    void loadMatrix(initialObject);
  }, [loadMatrix, initialObject]);

  const loadExplain = useCallback(
    async (principalId: string, objectRef: string) => {
      setExplainLoading(true);
      try {
        const data = await callOp<GrantExplainData>(
          "grant.explain",
          {
            subject: `principal:${principalId}`,
            object: objectRef,
          },
          token,
        );
        setExplain(data);
      } catch (err) {
        setToast({ text: err instanceof Error ? err.message : "加载继承链详情失败", error: true });
      } finally {
        setExplainLoading(false);
      }
    },
    [token],
  );

  useEffect(() => {
    if (!selectedPrincipalId || !selectedObject) return;
    setPendingMutation(null);
    void loadExplain(selectedPrincipalId, selectedObject);
  }, [selectedPrincipalId, selectedObject, loadExplain]);

  const confirmMutation = useCallback(async () => {
    if (!pendingMutation || !selectedPrincipalId || !selectedObject || saving) return;
    setSaving(true);
    try {
      const subject = `principal:${selectedPrincipalId}`;
      if (pendingMutation.kind === "set") {
        await callOp(
          "grant.create",
          {
            subject,
            relation: pendingMutation.relation,
            object: selectedObject,
            replaceExisting: true,
            ...(expiryHours ? { expiresInHours: expiryHours } : {}),
          },
          token,
        );
        setToast({
          text: `已授予「${RELATION_LABEL[pendingMutation.relation]}」权限并记录哈希审计链`,
        });
      } else {
        await callOp(
          "grant.revoke",
          {
            subject,
            object: selectedObject,
          },
          token,
        );
        setToast({ text: "已移除本级显式授权并记录哈希审计链" });
      }
      setPendingMutation(null);
      await Promise.all([
        loadMatrix(selectedObject),
        loadExplain(selectedPrincipalId, selectedObject),
      ]);
      onPermissionsChanged?.();
    } catch (err) {
      setToast({ text: err instanceof Error ? err.message : "权限变更失败", error: true });
    } finally {
      setSaving(false);
    }
  }, [
    pendingMutation,
    selectedPrincipalId,
    selectedObject,
    saving,
    expiryHours,
    token,
    loadMatrix,
    loadExplain,
    onPermissionsChanged,
  ]);

  // 全局 Esc / Enter 键盘路径：有二次确认时 Esc 先取消确认，Enter 执行确认；独立模式无确认时 Esc 关闭面板
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pendingMutation) {
          e.stopPropagation();
          e.stopImmediatePropagation?.();
          setPendingMutation(null);
        } else if (!embedded) {
          e.stopPropagation();
          onClose();
        }
      } else if (
        e.key === "Enter" &&
        pendingMutation &&
        !(e.target instanceof HTMLInputElement) &&
        !(e.target instanceof HTMLTextAreaElement)
      ) {
        e.preventDefault();
        void confirmMutation();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pendingMutation, embedded, onClose, confirmMutation]);

  const visiblePrincipals = useMemo(() => {
    if (!matrix) return [];
    return matrix.principals.filter((p) => {
      if (principalFilter === "agent") return p.kind === "agent";
      if (principalFilter === "human") return p.kind === "human";
      return true;
    });
  }, [matrix, principalFilter]);

  // 若筛选主体后当前选中主体不在可见列中，自动切到第一可见列
  useEffect(() => {
    if (visiblePrincipals.length === 0) return;
    if (!selectedPrincipalId || !visiblePrincipals.some((p) => p.id === selectedPrincipalId)) {
      setSelectedPrincipalId(visiblePrincipals[0]!.id);
    }
  }, [visiblePrincipals, selectedPrincipalId]);

  const { visibleResources, hasChildrenSet } = useMemo(() => {
    if (!matrix) return { visibleResources: [] as MatrixResource[], hasChildrenSet: new Set<string>() };
    const all = matrix.resources;
    const byObject = new Map(all.map((r) => [r.object, r]));
    const childParentSet = new Set<string>();
    for (const r of all) {
      if (r.parentObject) childParentSet.add(r.parentObject);
    }

    const q = resourceQuery.trim().toLowerCase();
    const keepSet = new Set<string>();

    if (q || onlyExplicit) {
      for (const r of all) {
        const matchesQuery = !q || r.title.toLowerCase().includes(q);
        const matchesExplicit =
          !onlyExplicit ||
          r.type === "workspace" ||
          r.type === "space" ||
          r.explicitGrantCount > 0 ||
          r.object === selectedObject;
        if (matchesQuery && matchesExplicit) {
          let cur: MatrixResource | undefined = r;
          let guard = 0;
          while (cur && guard++ < 20) {
            keepSet.add(cur.object);
            cur = cur.parentObject ? byObject.get(cur.parentObject) : undefined;
          }
        }
      }
    }

    const filtered = all.filter((r) => {
      if ((q || onlyExplicit) && !keepSet.has(r.object)) return false;
      // 当未处于搜索态时，检查是否有任何祖先处于折叠态
      if (!q) {
        let parentObj = r.parentObject;
        let guard = 0;
        while (parentObj && guard++ < 20) {
          if (collapsedObjects.has(parentObj)) return false;
          parentObj = byObject.get(parentObj)?.parentObject ?? null;
        }
      }
      return true;
    });

    return { visibleResources: filtered, hasChildrenSet: childParentSet };
  }, [matrix, resourceQuery, onlyExplicit, collapsedObjects, selectedObject]);

  const toggleCollapse = (objectRef: string) => {
    setCollapsedObjects((prev) => {
      const next = new Set(prev);
      if (next.has(objectRef)) next.delete(objectRef);
      else next.add(objectRef);
      return next;
    });
  };

  const selectCell = (objectRef: string, principalId: string, switchOnMobile = false) => {
    setSelectedObject(objectRef);
    setSelectedPrincipalId(principalId);
    if (switchOnMobile) {
      setMobilePane("inspector");
    }
  };

  const locateObjectInMatrix = (objectRef: string) => {
    if (!matrix) return;
    // 自动展开目标节点的所有上级
    const byObj = new Map(matrix.resources.map((r) => [r.object, r]));
    setCollapsedObjects((prev) => {
      const next = new Set(prev);
      let cur = byObj.get(objectRef);
      let guard = 0;
      while (cur && guard++ < 20) {
        next.delete(cur.object);
        cur = cur.parentObject ? byObj.get(cur.parentObject) : undefined;
      }
      return next;
    });
    setOnlyExplicit(false);
    setResourceQuery("");
    setSelectedObject(objectRef);
  };

  // 键盘方向键在矩阵单元格间移动焦点
  const handleGridKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    rowIdx: number,
    colIdx: number,
  ) => {
    let nextRow = rowIdx;
    let nextCol = colIdx;
    if (e.key === "ArrowDown") nextRow = Math.min(visibleResources.length - 1, rowIdx + 1);
    else if (e.key === "ArrowUp") nextRow = Math.max(0, rowIdx - 1);
    else if (e.key === "ArrowRight") nextCol = Math.min(visiblePrincipals.length - 1, colIdx + 1);
    else if (e.key === "ArrowLeft") nextCol = Math.max(0, colIdx - 1);
    else return;

    if (nextRow === rowIdx && nextCol === colIdx) return;
    e.preventDefault();
    const targetRes = visibleResources[nextRow];
    const targetPri = visiblePrincipals[nextCol];
    if (!targetRes || !targetPri) return;
    setSelectedObject(targetRes.object);
    setSelectedPrincipalId(targetPri.id);
    const key = `${targetRes.object}::${targetPri.id}`;
    cellRefs.current.get(key)?.focus();
  };

  const agentCount = matrix?.principals.filter((p) => p.kind === "agent").length ?? 0;
  const humanCount = matrix?.principals.filter((p) => p.kind === "human").length ?? 0;

  return (
    <div
      className={embedded ? `${styles.container} ${styles.containerEmbedded}` : styles.container}
      role={embedded ? "region" : "dialog"}
      aria-modal={embedded ? undefined : "true"}
      aria-label="权限与授权"
    >
      <header className={styles.header}>
        <div className={styles.headerTitleGroup}>
          <h2 className={styles.headerTitle}>权限与授权</h2>
          <span className={styles.headerSub}>主体 × 资源 × 动作矩阵 · 继承链可见</span>
        </div>
        {!embedded && (
          <div className={styles.headerRight}>
            <span className={styles.escHint}>Esc</span>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={onClose}
              aria-label="关闭权限与授权面板"
            >
              <CloseIcon />
            </button>
          </div>
        )}
      </header>

      <div className={styles.toolbar}>
        <div className={styles.toolbarLeft}>
          <div className={styles.segmented} role="tablist" aria-label="主体类型筛选">
            <button
              type="button"
              role="tab"
              aria-selected={principalFilter === "all"}
              data-active={String(principalFilter === "all")}
              className={styles.segBtn}
              onClick={() => setPrincipalFilter("all")}
            >
              全部主体 ({matrix?.principals.length ?? 0})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={principalFilter === "agent"}
              data-active={String(principalFilter === "agent")}
              className={styles.segBtn}
              onClick={() => setPrincipalFilter("agent")}
            >
              Agent ({agentCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={principalFilter === "human"}
              data-active={String(principalFilter === "human")}
              className={styles.segBtn}
              onClick={() => setPrincipalFilter("human")}
            >
              人类成员 ({humanCount})
            </button>
          </div>

          <div className={styles.searchWrap}>
            <span className={styles.searchIcon} aria-hidden>
              <SearchSmallIcon />
            </span>
            <input
              type="search"
              className={styles.searchInput}
              placeholder="筛选空间、目录或文档…"
              aria-label="筛选空间、目录或文档"
              value={resourceQuery}
              onChange={(e) => setResourceQuery(e.target.value)}
            />
          </div>

          <button
            type="button"
            className={styles.filterToggle}
            data-active={String(onlyExplicit)}
            aria-pressed={onlyExplicit}
            onClick={() => setOnlyExplicit((v) => !v)}
          >
            <span>仅看显式授权路径</span>
          </button>
        </div>

        <div className={styles.legend} aria-label="矩阵图例">
          <span className={styles.legendItem}>
            <span className={styles.legendDotDirect} aria-hidden />
            <span>实心：本级显式授予</span>
          </span>
          <span className={styles.legendItem}>
            <span className={styles.legendInheritedMark} aria-hidden>
              ↳
            </span>
            <span>虚线：沿上级继承</span>
          </span>
        </div>
      </div>

      <div className={styles.mobileSwitchBar} role="tablist" aria-label="移动端视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === "matrix"}
          data-active={String(mobilePane === "matrix")}
          className={styles.mobileTabBtn}
          onClick={() => setMobilePane("matrix")}
        >
          主体 × 资源矩阵
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mobilePane === "inspector"}
          data-active={String(mobilePane === "inspector")}
          className={styles.mobileTabBtn}
          onClick={() => setMobilePane("inspector")}
        >
          继承链与动作矩阵
        </button>
      </div>

      {toast && (
        <div
          className={styles.toastBar}
          data-error={toast.error ? "true" : undefined}
          role="status"
          aria-live="polite"
        >
          <span>{toast.text}</span>
          <button
            type="button"
            className={styles.toastClose}
            onClick={() => setToast(null)}
            aria-label="关闭通知"
          >
            知道了
          </button>
        </div>
      )}

      {loading ? (
        <div className={styles.emptyState}>正在加载权限矩阵…</div>
      ) : !matrix || visiblePrincipals.length === 0 ? (
        <div className={styles.emptyState}>当前筛选条件下暂无主体</div>
      ) : (
        <div className={styles.workspaceSplit}>
          {/* ── 左侧：主体 × 资源矩阵网格 ── */}
          <div
            className={styles.matrixPane}
            data-mobile-hidden={String(mobilePane !== "matrix")}
          >
            <div className={styles.matrixScroll}>
              <table className={styles.matrixTable} role="grid" aria-label="主体与资源权限矩阵">
                <thead>
                  <tr>
                    <th scope="col" className={styles.cornerHeader}>
                      资源层级 \ 主体
                    </th>
                    {visiblePrincipals.map((p) => (
                      <th
                        key={p.id}
                        scope="col"
                        className={styles.principalHeader}
                        data-selected-col={String(p.id === selectedPrincipalId)}
                      >
                        <div className={styles.principalHeadInner}>
                          <div className={styles.principalTitleRow}>
                            <span
                              className={styles.principalDot}
                              data-kind={p.kind}
                              aria-hidden
                            />
                            <span className={styles.principalName} title={p.displayName}>
                              {p.displayName}
                            </span>
                          </div>
                          <div className={styles.principalMeta}>
                            <span className={styles.principalHandle}>@{p.handle}</span>
                            {p.kind === "agent" && (
                              <span className={styles.trustMicro}>L{p.trustLevel}</span>
                            )}
                            {p.status !== "active" && (
                              <span className={styles.suspendedMicro}>已暂停</span>
                            )}
                          </div>
                        </div>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visibleResources.length === 0 ? (
                    <tr>
                      <td
                        colSpan={visiblePrincipals.length + 1}
                        className={styles.emptyState}
                      >
                        没有匹配的文档或空间
                      </td>
                    </tr>
                  ) : (
                    visibleResources.map((resItem, rIdx) => {
                      const hasChildren = hasChildrenSet.has(resItem.object);
                      const isCollapsed = collapsedObjects.has(resItem.object);
                      const rowCells = matrix.cells[resItem.object] ?? {};

                      return (
                        <tr key={resItem.object} className={styles.matrixRow}>
                          <th
                            scope="row"
                            className={styles.resourceCell}
                            data-selected-row={String(resItem.object === selectedObject)}
                          >
                            <div
                              className={styles.resourceRowInner}
                              style={{ paddingLeft: `${Math.min(resItem.depth, 6) * 14}px` }}
                            >
                              {hasChildren && !resourceQuery.trim() ? (
                                <button
                                  type="button"
                                  className={styles.treeTwist}
                                  onClick={() => toggleCollapse(resItem.object)}
                                  aria-label={isCollapsed ? `展开 ${resItem.title}` : `折叠 ${resItem.title}`}
                                  aria-expanded={!isCollapsed}
                                >
                                  <ChevronIcon collapsed={isCollapsed} />
                                </button>
                              ) : (
                                <span className={styles.treeSpacer} aria-hidden />
                              )}

                              <span className={styles.resourceIcon} aria-hidden>
                                <ResourceTypeIcon type={resItem.type} nodeType={resItem.nodeType} />
                              </span>

                              <button
                                type="button"
                                className={styles.resourceTitleBtn}
                                data-type={resItem.type}
                                title={resItem.title}
                                onClick={() => setSelectedObject(resItem.object)}
                              >
                                {resItem.title}
                              </button>

                              {resItem.reviewState === "verified" && (
                                <span className={styles.verifiedTag} title="已验证知识，受风险抬升保护">
                                  已验证
                                </span>
                              )}
                              {resItem.explicitGrantCount > 0 && (
                                <span
                                  className={styles.explicitCountTag}
                                  title={`本级含 ${resItem.explicitGrantCount} 条显式授权`}
                                >
                                  {resItem.explicitGrantCount}
                                </span>
                              )}
                            </div>
                          </th>

                          {visiblePrincipals.map((p, cIdx) => {
                            const cell = rowCells[p.id];
                            const isSelected =
                              resItem.object === selectedObject && p.id === selectedPrincipalId;
                            const cellKey = `${resItem.object}::${p.id}`;
                            const primary = cell?.primaryRelation ?? null;
                            const isDirectMode =
                              cell?.source === "direct" ||
                              (cell?.source === "both" && cell.directPrimary === primary);

                            return (
                              <td key={p.id} className={styles.matrixDataCell}>
                                <button
                                  ref={(el) => {
                                    if (el) cellRefs.current.set(cellKey, el);
                                    else cellRefs.current.delete(cellKey);
                                  }}
                                  type="button"
                                  className={styles.cellBtn}
                                  data-selected={String(isSelected)}
                                  data-blocked={cell?.statusBlocked ? "true" : undefined}
                                  aria-label={`${p.displayName} 在 ${resItem.title} 上的权限：${
                                    primary ? RELATION_LABEL[primary] : "无权限"
                                  }${
                                    cell?.source === "inherited" && cell.inheritedFrom
                                      ? `（继承自 ${cell.inheritedFrom.title}）`
                                      : ""
                                  }`}
                                  onClick={() => selectCell(resItem.object, p.id, true)}
                                  onKeyDown={(e) => handleGridKeyDown(e, rIdx, cIdx)}
                                >
                                  {!primary ? (
                                    <span className={styles.cellEmpty} aria-hidden>
                                      —
                                    </span>
                                  ) : (
                                    <>
                                      <span
                                        className={styles.rolePill}
                                        data-mode={isDirectMode ? "direct" : "inherited"}
                                        data-rel={primary}
                                        data-agent={p.kind === "agent" ? "true" : undefined}
                                      >
                                        {isDirectMode ? (
                                          <span className={styles.directDot} aria-hidden />
                                        ) : (
                                          <span className={styles.inheritGlyph} aria-hidden>
                                            ↳
                                          </span>
                                        )}
                                        <span>{RELATION_LABEL[primary]}</span>
                                        {cell?.directExpiresAt && isDirectMode && (
                                          <ClockMiniIcon />
                                        )}
                                      </span>

                                      {cell?.statusBlocked ? (
                                        <span className={styles.cellSourceHint}>已暂停拦截</span>
                                      ) : cell?.source === "inherited" && cell.inheritedFrom ? (
                                        <span
                                          className={styles.cellSourceHint}
                                          title={`继承自 ${SCOPE_LABEL[cell.inheritedFrom.type]}：${cell.inheritedFrom.title}`}
                                        >
                                          自 {cell.inheritedFrom.title}
                                        </span>
                                      ) : cell?.source === "both" && cell.inheritedFrom ? (
                                        <span
                                          className={styles.cellSourceHint}
                                          title={`本级显式「${
                                            cell.directPrimary ? RELATION_LABEL[cell.directPrimary] : ""
                                          }」，同时上级「${cell.inheritedFrom.title}」授予「${
                                            RELATION_LABEL[cell.inheritedFrom.relation]
                                          }」`}
                                        >
                                          含上级继承
                                        </span>
                                      ) : null}
                                    </>
                                  )}
                                </button>
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* ── 右侧：选中单元格检视与配置面板 ── */}
          <aside
            className={styles.inspectorPane}
            aria-label="单元格权限溯源与动作能力详情"
            data-mobile-hidden={String(mobilePane !== "inspector")}
          >
            {explainLoading && !explain ? (
              <div className={styles.emptyState}>正在解析继承链…</div>
            ) : !explain ? (
              <div className={styles.emptyState}>点击左侧矩阵中的任意单元格查看权限继承链与可执行动作</div>
            ) : (
              <>
                {/* 1. 当前主体 × 资源头部摘要卡 */}
                <div className={styles.inspectorCard}>
                  <div className={styles.pairRow}>
                    <div className={styles.pairEntity}>
                      <span className={styles.kindBadge} data-kind={explain.principal.kind}>
                        {explain.principal.kind === "agent"
                          ? `Agent · L${explain.principal.trustLevel}`
                          : "人类成员"}
                      </span>
                      <span className={styles.pairTitle}>{explain.principal.displayName}</span>
                      <span className={styles.pairHandle}>@{explain.principal.handle}</span>
                    </div>
                  </div>

                  <div className={styles.pairRow}>
                    <div className={styles.pairEntity}>
                      <span className={styles.kindBadge}>
                        {explain.resource.type === "node"
                          ? explain.resource.nodeType === "collection"
                            ? "集合"
                            : "文档"
                          : SCOPE_LABEL[explain.resource.type]}
                      </span>
                      <span className={styles.pairTitle}>{explain.resource.title}</span>
                      {explain.resource.reviewState === "verified" && (
                        <span className={styles.verifiedTag}>已验证</span>
                      )}
                    </div>
                    {explain.resource.type === "node" && onNavigateNode && (
                      <button
                        type="button"
                        className={styles.jumpDocBtn}
                        onClick={() => onNavigateNode(explain.resource.id)}
                      >
                        打开页面
                      </button>
                    )}
                  </div>

                  <div className={styles.effectiveBanner}>
                    <span className={styles.effectiveLabel}>最终生效权限</span>
                    <span className={styles.effectiveValue}>
                      {explain.cell.statusBlocked
                        ? "已暂停（运行期拦截）"
                        : explain.cell.primaryRelation
                          ? `${RELATION_LABEL[explain.cell.primaryRelation]}${
                              explain.cell.source === "inherited" && explain.cell.inheritedFrom
                                ? ` · 继承自「${explain.cell.inheritedFrom.title}」`
                                : explain.cell.source === "direct"
                                  ? " · 本级显式授予"
                                  : explain.cell.source === "both"
                                    ? " · 本级 + 上级叠加"
                                    : ""
                            }`
                          : "无权限"}
                    </span>
                  </div>
                </div>

                {/* 2. 本级角色分段配置（零下拉框堆叠 + 二次确认） */}
                <section className={styles.section}>
                  <div className={styles.sectionHeader}>
                    <h3 className={styles.sectionTitle}>本级显式授权设置</h3>
                    <span className={styles.sectionSub}>
                      {explain.cell.directPrimary
                        ? `当前本级：${RELATION_LABEL[explain.cell.directPrimary]}`
                        : "当前本级：未设置显式授权"}
                    </span>
                  </div>

                  {!explain.manageability.canManage ? (
                    <p className={styles.readonlyNotice}>
                      {explain.manageability.disabledReason ?? "当前没有修改此资源授权的权限"}
                    </p>
                  ) : (
                    <>
                      <div className={styles.roleGrid} role="group" aria-label="选择本级授权角色">
                        <button
                          type="button"
                          className={styles.roleChoiceBtn}
                          data-current={String(explain.cell.directRelations.length === 0)}
                          data-pending={String(pendingMutation?.kind === "clear")}
                          disabled={explain.cell.directRelations.length === 0}
                          onClick={() => setPendingMutation({ kind: "clear" })}
                        >
                          无显式授权
                        </button>
                        {ROLE_ORDER.map((rel) => {
                          const allowed = explain.manageability.allowedRelations.includes(rel);
                          const isCurrentDirect =
                            explain.cell.directRelations.length === 1 &&
                            explain.cell.directPrimary === rel;
                          const isPending =
                            pendingMutation?.kind === "set" && pendingMutation.relation === rel;
                          const disabledTip = !allowed
                            ? explain.principal.kind === "agent" &&
                              (rel === "owner" || rel === "approver")
                              ? "治理硬约束：仅人类成员可担任审批者或所有者"
                              : "超出您在该资源上的权限范围"
                            : undefined;

                          return (
                            <button
                              key={rel}
                              type="button"
                              className={styles.roleChoiceBtn}
                              data-current={String(isCurrentDirect)}
                              data-pending={String(isPending)}
                              disabled={!allowed}
                              title={disabledTip}
                              onClick={() => {
                                if (isCurrentDirect && !expiryHours) {
                                  setPendingMutation(null);
                                  return;
                                }
                                setPendingMutation({ kind: "set", relation: rel });
                              }}
                            >
                              {RELATION_LABEL[rel]}
                            </button>
                          );
                        })}
                      </div>

                      <div className={styles.expiryRow}>
                        <span>授权时效：</span>
                        {EXPIRY_OPTIONS.map((opt) => (
                          <button
                            key={opt.label}
                            type="button"
                            className={styles.expiryChip}
                            data-active={String(expiryHours === opt.hours)}
                            onClick={() => setExpiryHours(opt.hours)}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </>
                  )}

                  {/* 上级覆盖提示：帮助用户一眼理解为何移除子级后仍可能有继承权限 */}
                  {explain.cell.inheritedFrom && (
                    <div className={styles.inheritTipBox}>
                      <span>
                        上级「{SCOPE_LABEL[explain.cell.inheritedFrom.type]} ·{" "}
                        {explain.cell.inheritedFrom.title}」当前授予了「
                        {RELATION_LABEL[explain.cell.inheritedFrom.relation]}
                        」，会自动向下覆盖子资源。若需收敛为仅单目录可访问，可先跳转至该上级调整。
                      </span>
                      <button
                        type="button"
                        className={styles.locateAncestorBtn}
                        onClick={() => locateObjectInMatrix(explain.cell.inheritedFrom!.object)}
                      >
                        定位到上级「{explain.cell.inheritedFrom.title}」→
                      </button>
                    </div>
                  )}

                  {pendingMutation && (
                    <div className={styles.confirmBox} role="region" aria-label="权限变更二次确认">
                      <p className={styles.confirmText}>
                        {pendingMutation.kind === "set" ? (
                          <>
                            确认将 <strong>{explain.principal.displayName}</strong> 在「
                            <strong>{explain.resource.title}</strong>」上的本级角色设为「
                            <strong>{RELATION_LABEL[pendingMutation.relation]}</strong>」（
                            {EXPIRY_OPTIONS.find((o) => o.hours === expiryHours)?.label ?? "永久有效"}
                            ）？下级资源将自动继承该授权。
                          </>
                        ) : (
                          <>
                            确认移除 <strong>{explain.principal.displayName}</strong> 在「
                            <strong>{explain.resource.title}</strong>」上的本级显式授权？
                            {explain.cell.inheritedFrom
                              ? `移除后将回退为继承自「${explain.cell.inheritedFrom.title}」的「${
                                  RELATION_LABEL[explain.cell.inheritedFrom.relation]
                                }」权限。`
                              : "移除后该主体在此资源上将变为「无权限」。"}
                          </>
                        )}
                      </p>
                      <div className={styles.confirmActions}>
                        <button
                          type="button"
                          className={styles.confirmPrimaryBtn}
                          disabled={saving}
                          onClick={() => void confirmMutation()}
                        >
                          {saving ? "保存中…" : "确认变更"}
                        </button>
                        <button
                          type="button"
                          className={styles.confirmCancelBtn}
                          disabled={saving}
                          onClick={() => setPendingMutation(null)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                </section>

                {/* 3. 继承链可视化（自顶向下：工作空间 → 空间 → 父目录 → 目标节点） */}
                <section className={styles.section}>
                  <div className={styles.sectionHeader}>
                    <h3 className={styles.sectionTitle}>继承链溯源（为什么有权限）</h3>
                    <span className={styles.sectionSub}>共 {explain.chain.length} 级路径</span>
                  </div>

                  <ol className={styles.chainList}>
                    {explain.chain.map((step) => (
                      <li
                        key={step.object}
                        className={styles.chainItem}
                        data-effective={String(step.contributesEffective)}
                      >
                        <span className={styles.chainNodeDot} aria-hidden />
                        <button
                          type="button"
                          className={styles.chainCard}
                          onClick={() => locateObjectInMatrix(step.object)}
                          title={`在矩阵中定位到 ${step.title}`}
                        >
                          <div className={styles.chainTopRow}>
                            <span className={styles.chainScopeTag}>
                              {step.isTarget
                                ? `当前目标 · ${SCOPE_LABEL[step.type]}`
                                : SCOPE_LABEL[step.type]}
                            </span>
                            {step.contributesEffective && (
                              <span className={styles.effectiveSourceBadge}>当前生效来源</span>
                            )}
                          </div>
                          <div className={styles.chainTitle}>{step.title}</div>
                          {step.grants.length > 0 ? (
                            <div className={styles.chainGrantMeta}>
                              {step.grants
                                .map((g) => {
                                  const exp = g.expiresAt
                                    ? ` · 至 ${new Date(g.expiresAt).toLocaleDateString("zh-CN")}`
                                    : "";
                                  return `显式授予「${RELATION_LABEL[g.relation]}」（由 ${g.grantedByName} 授予${exp}）`;
                                })
                                .join("；")}
                            </div>
                          ) : (
                            <div className={styles.chainPassMeta}>无本级显式授权（透传上级）</div>
                          )}
                        </button>
                      </li>
                    ))}
                  </ol>
                </section>

                {/* 4. 7 项平台动作能力矩阵（结合授权关系 × Agent 信任阶梯 × 已验证保护） */}
                <section className={styles.section}>
                  <div className={styles.sectionHeader}>
                    <h3 className={styles.sectionTitle}>动作能力矩阵</h3>
                    <span className={styles.sectionSub}>权限 × 信任阶梯 × 风险分级综合判定</span>
                  </div>

                  <ul className={styles.actionList}>
                    {explain.actions.map((act) => (
                      <li key={act.key} className={styles.actionRow}>
                        <div className={styles.actionTop}>
                          <span className={styles.actionLabel}>{act.label}</span>
                          <span
                            className={styles.decisionBadge}
                            data-decision={act.decision}
                          >
                            {DECISION_LABEL[act.decision]}
                          </span>
                        </div>
                        <div className={styles.actionHint}>{act.opsHint}</div>
                        <div className={styles.actionReason}>{act.reason}</div>
                      </li>
                    ))}
                  </ul>
                </section>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

/* ── 纯 SVG 线性图标（遵循 docs/03-design.md §5：一律用 SVG，不用 emoji） ── */

function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function SearchSmallIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  );
}

function ChevronIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ transform: collapsed ? "rotate(-90deg)" : "rotate(0deg)", transition: "transform 120ms ease" }}
    >
      <path d="M3 4.5L6 7.5L9 4.5" />
    </svg>
  );
}

function ResourceTypeIcon({ type, nodeType }: { type: TargetType; nodeType: string | null }) {
  if (type === "workspace") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <path d="M2 6.5h12M6 6.5v7" />
      </svg>
    );
  }
  if (type === "space") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.8h4.5A1.5 1.5 0 0 1 14 6.3v5.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
      </svg>
    );
  }
  if (nodeType === "collection") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2.2" y="2.5" width="11.6" height="11" rx="1.6" />
        <path d="M2.2 6h11.6M2.2 9.8h11.6M6.5 6v7.5" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.2h5.5L13 5.7v8.1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M9.5 2.2v3.5H13M5.5 8.5h5M5.5 11h3.5" />
    </svg>
  );
}

function ClockMiniIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-label="临时时效授权">
      <circle cx="6" cy="6" r="4.5" />
      <path d="M6 3.6V6l1.6 1" />
    </svg>
  );
}
