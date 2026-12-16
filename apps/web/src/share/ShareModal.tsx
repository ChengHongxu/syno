import { DialogFooter, Select, dismissOverlayOnEscape, registerOverlay } from "@syno/ui";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../lib/api.ts";
import {
  NodePermissionsModal,
  RELATION_LABELS,
  RELATION_RANK,
  SOURCE_TYPE_LABELS,
  deduplicateInheritedGrants,
  type DirectNodeGrantItem,
  type NodePermissionsData,
  type Relation,
} from "../permissions/NodePermissionsModal.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import {
  formatPublishOptions, formatShareActorCounts, getSharePopoverPlacement,
  PUBLISH_EXPIRY_OPTIONS, type ExpiryPreset,
} from "./ShareModal.helpers.ts";
import styles from "./ShareModal.module.css";

interface ShareLinkView {
  id: string;
  token: string;
  urlPath: string;
  targetType: "node" | "space";
  targetId: string;
  targetTitle: string;
  spaceId: string;
  nodeId: string | null;
  title: string;
  includeChildren: boolean;
  allowComments: boolean;
  allowIndexing: boolean;
  hasPassword: boolean;
  expiresAt: string | null;
  isExpired: boolean;
  isActive: boolean;
  viewCount: number;
  commentCount: number;
  lastViewedAt: string | null;
  createdBy: string;
  createdByName: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ShareOverviewResult {
  nodeId: string | null;
  nodeTitle: string | null;
  spaceId: string;
  spaceName: string;
  viewerCanPublishNode: boolean;
  viewerCanPublishSpace: boolean;
  nodeShares: ShareLinkView[];
  spaceShares: ShareLinkView[];
}

interface ShareCommentView {
  id: string;
  shareId: string;
  shareToken: string;
  nodeId: string;
  nodeTitle: string;
  blockId: string | null;
  authorName: string;
  authorContact: string | null;
  body: string;
  status: "visible" | "hidden";
  createdAt: string;
}

type PrimaryTab = "share" | "publish";

export type ShareModalInitialTab =
  | "node"
  | "space"
  | "comments"
  | "permissions"
  | "share"
  | "publish";

export interface ShareAnchorRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ShareModalProps {
  token: string;
  nodeId: string | null;
  spaceId: string;
  initialTab?: ShareModalInitialTab;
  spaceName?: string;
  nodeTitle?: string;
  anchorRect?: ShareAnchorRect | null;
  onClose: () => void;
  onOpenFullMatrix?: (objectRef: string) => void;
}

interface DirectMemberRow {
  principalId: string;
  grantId: string;
  displayName: string;
  handle: string;
  kind: "human" | "agent" | "service";
  directRelation: Relation;
  higherInheritedRelation: Relation | null;
}

function computeExpiryIso(preset: ExpiryPreset): string | null {
  if (preset === "never") return null;
  if (preset === "7d") return new Date(Date.now() + 7 * 86_400_000).toISOString();
  if (preset === "30d") return new Date(Date.now() + 30 * 86_400_000).toISOString();
  return new Date(Date.now() + 90 * 86_400_000).toISOString();
}

function fmtTime(iso: string | null): string {
  if (!iso) return "永久有效";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function initialChar(name: string): string {
  const trimmed = name.trim();
  return trimmed ? trimmed.slice(0, 1).toUpperCase() : "?";
}

function resolveInitialPrimaryTab(
  initialTab: ShareModalInitialTab | undefined,
  nodeId: string | null,
): PrimaryTab {
  if (initialTab === "publish" || initialTab === "space" || initialTab === "comments") {
    return "publish";
  }
  if (!nodeId) return "publish";
  return "share";
}

export function ShareModal({
  token,
  nodeId,
  spaceId,
  initialTab,
  spaceName,
  nodeTitle,
  anchorRect,
  onClose,
  onOpenFullMatrix,
}: ShareModalProps) {
  const [tab, setTab] = useState<PrimaryTab>(() => resolveInitialPrimaryTab(initialTab, nodeId));
  const [publishScope, setPublishScope] = useState<"node" | "space">(() =>
    initialTab === "space" || !nodeId ? "space" : "node",
  );
  const [advancedView, setAdvancedView] = useState(false);
  const [inheritedExpanded, setInheritedExpanded] = useState(false);
  const [commentsExpanded, setCommentsExpanded] = useState(() => initialTab === "comments");

  // 数据状态
  const [overview, setOverview] = useState<ShareOverviewResult | null>(null);
  const [comments, setComments] = useState<ShareCommentView[]>([]);
  const [canModerate, setCanModerate] = useState(false);
  const [permData, setPermData] = useState<NodePermissionsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pageCopied, setPageCopied] = useState(false);

  // 共享标签：邀请成员 combobox 状态
  const [principalQuery, setPrincipalQuery] = useState("");
  const [selectedPrincipalId, setSelectedPrincipalId] = useState("");
  const [selectedRelation, setSelectedRelation] = useState<Relation>("editor");
  const [principalMenuOpen, setPrincipalMenuOpen] = useState(false);
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const comboboxRef = useRef<HTMLDivElement>(null);

  // 发布标签：表单状态
  const [publishOptionsOpen, setPublishOptionsOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [password, setPassword] = useState("");
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>("never");
  const [includeChildren, setIncludeChildren] = useState(true);
  const [allowComments, setAllowComments] = useState(true);
  const [allowIndexing, setAllowIndexing] = useState(true);

  // 行内修改密码状态
  const [pwdEditId, setPwdEditId] = useState<string | null>(null);
  const [pwdDraft, setPwdDraft] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [ov, cm, perm] = await Promise.all([
        callOp<ShareOverviewResult>(
          "share.list",
          {
            nodeId: nodeId ?? undefined,
            spaceId,
          },
          token,
        ),
        callOp<{ canModerate: boolean; comments: ShareCommentView[] }>(
          "share.comments.list",
          nodeId ? { nodeId } : { spaceId },
          token,
        ),
        nodeId
          ? callOp<NodePermissionsData>("node.permissions", { nodeId }, token).catch(() => null)
          : Promise.resolve(null),
      ]);
      setOverview(ov);
      setComments(cm.comments);
      setCanModerate(cm.canModerate);
      setPermData(perm);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载分享设置失败");
    } finally {
      setLoading(false);
    }
  }, [nodeId, spaceId, token]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const overlayId = useId();
  const popoverRef = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useLayoutEffect(() => {
    const content = popoverRef.current;
    if (!content) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const unregister = registerOverlay({ id: overlayId, content, opener });
    content.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => dismissOverlayOnEscape(overlayId, event, closeRef.current);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      unregister();
    };
  }, [overlayId]);

  // 点击 combobox 外部时收起候选菜单
  useEffect(() => {
    if (!principalMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (comboboxRef.current && !comboboxRef.current.contains(e.target as Node)) {
        setPrincipalMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [principalMenuOpen]);

  const [popoverStyle, setPopoverStyle] = useState<React.CSSProperties>();
  useLayoutEffect(() => {
    if (!anchorRect) {
      setPopoverStyle(undefined);
      return;
    }
    const anchor = {
      top: anchorRect.top,
      bottom: anchorRect.bottom,
      rightInset: window.innerWidth - anchorRect.right,
    };
    const centerX = (anchorRect.left + anchorRect.right) / 2;
    const centerY = (anchorRect.top + anchorRect.bottom) / 2;
    const focused = document.activeElement;
    const focusedRect = focused?.matches("button, [role=button]") ? focused.getBoundingClientRect() : null;
    const trigger = focusedRect && focusedRect.left <= centerX && centerX <= focusedRect.right &&
      focusedRect.top <= centerY && centerY <= focusedRect.bottom
      ? focused
      : document.elementsFromPoint(centerX, centerY).find((element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        return left === anchorRect.left && right === anchorRect.right &&
          top === anchorRect.top && bottom === anchorRect.bottom;
      });
    const sync = () => {
      const liveRect = trigger?.getBoundingClientRect();
      const placementAnchor = liveRect?.width && liveRect.height ? {
        top: liveRect.top,
        bottom: liveRect.bottom,
        rightInset: window.innerWidth - liveRect.right,
      } : anchor;
      setPopoverStyle(getSharePopoverPlacement(placementAnchor, window.innerWidth, window.innerHeight));
    };
    sync();
    window.addEventListener("resize", sync);
    // The top bar can remove action labels after the resize event at a breakpoint.
    const triggerGroup = trigger?.parentElement;
    const observer = triggerGroup ? new MutationObserver(sync) : null;
    if (triggerGroup && observer) observer.observe(triggerGroup, { childList: true, subtree: true });
    return () => {
      window.removeEventListener("resize", sync);
      observer?.disconnect();
    };
  }, [anchorRect]);

  // 按 principalId 合并去重直接授权与继承授权（每人/Agent 仅出现一次）
  const { directMembers, inheritedOnlyMembers } = useMemo(() => {
    if (!permData) {
      return { directMembers: [] as DirectMemberRow[], inheritedOnlyMembers: [] as ReturnType<typeof deduplicateInheritedGrants> };
    }

    const bestDirectByPrincipal = new Map<string, DirectNodeGrantItem>();
    for (const g of permData.directGrants) {
      const prev = bestDirectByPrincipal.get(g.principalId);
      if (!prev || (RELATION_RANK[g.relation] ?? 0) > (RELATION_RANK[prev.relation] ?? 0)) {
        bestDirectByPrincipal.set(g.principalId, g);
      }
    }

    const dedupedInherited = deduplicateInheritedGrants(permData.inheritedGrants);
    const inheritedByPrincipal = new Map(dedupedInherited.map((g) => [g.principalId, g]));

    const directList: DirectMemberRow[] = Array.from(bestDirectByPrincipal.values())
      .map((g) => {
        const inh = inheritedByPrincipal.get(g.principalId);
        const higherInheritedRelation =
          inh && (RELATION_RANK[inh.relation] ?? 0) > (RELATION_RANK[g.relation] ?? 0)
            ? inh.relation
            : null;
        return {
          principalId: g.principalId,
          grantId: g.id,
          displayName: g.displayName,
          handle: g.handle,
          kind: g.kind,
          directRelation: g.relation,
          higherInheritedRelation,
        };
      })
      .sort((a, b) => {
        const aEffective = Math.max(
          RELATION_RANK[a.directRelation] ?? 0,
          a.higherInheritedRelation ? (RELATION_RANK[a.higherInheritedRelation] ?? 0) : 0,
        );
        const bEffective = Math.max(
          RELATION_RANK[b.directRelation] ?? 0,
          b.higherInheritedRelation ? (RELATION_RANK[b.higherInheritedRelation] ?? 0) : 0,
        );
        if (bEffective !== aEffective) return bEffective - aEffective;
        return a.displayName.localeCompare(b.displayName, "zh-CN");
      });

    const inheritedOnly = dedupedInherited.filter((g) => !bestDirectByPrincipal.has(g.principalId));

    return { directMembers: directList, inheritedOnlyMembers: inheritedOnly };
  }, [permData]);

  // 可邀请成员候选列表
  const filteredPrincipals = useMemo(() => {
    if (!permData) return [];
    const q = principalQuery.trim().toLowerCase();
    if (!q) return permData.candidatePrincipals;
    return permData.candidatePrincipals.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.handle.toLowerCase().includes(q) ||
        (p.kind === "agent" && "agent".includes(q)),
    );
  }, [permData, principalQuery]);

  const selectedPrincipal = useMemo(
    () => permData?.candidatePrincipals.find((p) => p.id === selectedPrincipalId) ?? null,
    [permData, selectedPrincipalId],
  );

  const availableRelationsForInvite = useMemo<Relation[]>(() => {
    if (!permData) return [];
    return permData.viewerAllowedRelations.filter((r) => {
      if (selectedPrincipal?.kind === "agent" && (r === "owner" || r === "approver")) {
        return false;
      }
      return true;
    });
  }, [permData, selectedPrincipal]);

  useEffect(() => {
    if (
      availableRelationsForInvite.length > 0 &&
      !availableRelationsForInvite.includes(selectedRelation)
    ) {
      const preferred: Relation = availableRelationsForInvite.includes("editor")
        ? "editor"
        : availableRelationsForInvite[0]!;
      setSelectedRelation(preferred);
    }
  }, [availableRelationsForInvite, selectedRelation]);

  useEffect(() => {
    setHighlightedIdx(0);
  }, [principalQuery, principalMenuOpen]);

  const resolvedSpaceName =
    spaceName || permData?.node.spaceName || overview?.spaceName || "当前空间";
  const resolvedNodeTitle =
    nodeTitle || permData?.node.title || overview?.nodeTitle || "当前页面";

  const activeScope: "node" | "space" = !nodeId ? "space" : publishScope;
  const publishOptionsSummary = formatPublishOptions({
    hasCustomTitle: Boolean(title.trim()),
    hasPassword: Boolean(password.trim()),
    expiryPreset,
    includeChildren: activeScope === "space" || includeChildren,
    allowComments,
    allowIndexing,
  });
  const canCreateInActiveScope = useMemo(() => {
    if (!overview) return false;
    return activeScope === "node" ? overview.viewerCanPublishNode : overview.viewerCanPublishSpace;
  }, [activeScope, overview]);

  const currentShares = useMemo(() => {
    if (!overview) return [];
    return activeScope === "node" ? overview.nodeShares : overview.spaceShares;
  }, [activeScope, overview]);

  const hasActivePublicShare = useMemo(() => {
    if (!overview) return false;
    return (
      overview.nodeShares.some((s) => s.isActive) ||
      overview.spaceShares.some((s) => s.isActive)
    );
  }, [overview]);

  async function handleInviteMember(e: React.FormEvent) {
    e.preventDefault();
    if (!nodeId || busy) return;
    let targetId = selectedPrincipalId;
    if (!targetId && filteredPrincipals.length === 1 && principalQuery.trim()) {
      targetId = filteredPrincipals[0]!.id;
    }
    if (!targetId) {
      setPrincipalMenuOpen(true);
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await callOp(
        "grant.create",
        {
          subject: `principal:${targetId}`,
          relation: selectedRelation,
          object: `node:${nodeId}`,
          replaceExisting: true,
        },
        token,
      );
      setSelectedPrincipalId("");
      setPrincipalQuery("");
      setPrincipalMenuOpen(false);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "邀请成员失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleChangeDirectRole(principalId: string, relation: Relation) {
    if (!nodeId || busy) return;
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
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "调整成员权限失败");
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
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "移除成员权限失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePublish(e: React.FormEvent) {
    e.preventDefault();
    if (!overview || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const expiresAt = computeExpiryIso(expiryPreset);
      const res = await callOp<{ share: ShareLinkView }>(
        "share.create",
        {
          targetType: activeScope,
          targetId: activeScope === "node" ? overview.nodeId! : overview.spaceId,
          title: title.trim() || undefined,
          includeChildren: activeScope === "space" ? true : includeChildren,
          allowComments,
          allowIndexing: password.trim() ? false : allowIndexing,
          password: password.trim() || null,
          expiresAt,
        },
        token,
      );
      setTitle("");
      setPassword("");
      setExpiryPreset("never");
      setPublishOptionsOpen(false);
      setNotice(`已发布公开链接：${window.location.origin}${res.share.urlPath}`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "发布链接失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleShare(
    share: ShareLinkView,
    patch: Partial<{ allowComments: boolean; allowIndexing: boolean; includeChildren: boolean }>,
  ) {
    setBusy(true);
    setError(null);
    try {
      await callOp("share.update", { shareId: share.id, ...patch }, token);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新发布设置失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleSavePassword(shareId: string, clear: boolean) {
    setBusy(true);
    setError(null);
    try {
      await callOp(
        "share.update",
        {
          shareId,
          password: clear ? "" : pwdDraft.trim(),
        },
        token,
      );
      setPwdEditId(null);
      setPwdDraft("");
      setNotice(clear ? "已移除访问密码" : "已更新访问密码，旧访客需重新输入密码");
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "修改访问密码失败");
    } finally {
      setBusy(false);
    }
  }

  const [confirmState, setConfirmState] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => Promise<void>;
  } | null>(null);

  function handleRevokeShare(share: ShareLinkView) {
    setConfirmState({
      title: "取消公开发布",
      message: "取消发布后，外部访客将立即无法访问此链接，确认继续？",
      confirmLabel: "取消发布",
      onConfirm: async () => {
        setBusy(true);
        setError(null);
        try {
          await callOp("share.revoke", { shareId: share.id }, token);
          setNotice("已取消公开发布");
          await loadAll();
        } catch (err) {
          setError(err instanceof Error ? err.message : "取消发布失败");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  async function executeModerateComment(commentId: string, action: "hide" | "show" | "delete") {
    setBusy(true);
    setError(null);
    try {
      await callOp("share.comment.moderate", { commentId, action }, token);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "处理评论失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleModerateComment(commentId: string, action: "hide" | "show" | "delete") {
    if (action === "delete") {
      setConfirmState({
        title: "删除访客评论",
        message: "永久删除该条访客评论？此操作不可撤销。",
        confirmLabel: "删除",
        onConfirm: () => executeModerateComment(commentId, "delete"),
      });
      return;
    }
    await executeModerateComment(commentId, action);
  }

  function copyShareLink(share: ShareLinkView) {
    const fullUrl = `${window.location.origin}${share.urlPath}`;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(fullUrl);
    }
    setCopiedId(share.id);
    window.setTimeout(() => setCopiedId((prev) => (prev === share.id ? null : prev)), 1800);
  }

  function copyCurrentPageLink() {
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(window.location.href);
    }
    setPageCopied(true);
    window.setTimeout(() => setPageCopied(false), 1800);
  }

  function handleComboboxKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (principalMenuOpen && e.key === "Escape") {
      e.preventDefault();
      setPrincipalMenuOpen(false);
      return;
    }
    if (!principalMenuOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      setPrincipalMenuOpen(true);
      return;
    }
    if (!principalMenuOpen || filteredPrincipals.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlightedIdx((idx) => (idx + 1) % filteredPrincipals.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlightedIdx((idx) => (idx - 1 + filteredPrincipals.length) % filteredPrincipals.length);
    } else if (e.key === "Enter" && !selectedPrincipalId) {
      const pick = filteredPrincipals[highlightedIdx];
      if (pick) {
        e.preventDefault();
        setSelectedPrincipalId(pick.id);
        setPrincipalQuery(pick.displayName);
        setPrincipalMenuOpen(false);
      }
    }
  }

  return (
    <>
      <div className={styles.clickCatcher} onClick={onClose} aria-hidden />
      <section
        ref={popoverRef}
        className={styles.popover}
        style={popoverStyle}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="公开分享与访客评论"
        data-testid="share-popover"
      >
        {/* 顶部 44px 标签栏 / 二级视图返回栏 */}
        <header className={styles.header}>
          {advancedView && nodeId ? (
            <div className={styles.subviewHeaderLeft}>
              <button
                type="button"
                className={styles.backBtn}
                onClick={() => setAdvancedView(false)}
              >
                <span aria-hidden>←</span>
                <span>返回共享</span>
              </button>
              <span className={styles.subviewSep} aria-hidden>·</span>
              <span className={styles.subviewTitle}>块级权限例外</span>
            </div>
          ) : (
            <div className={styles.tabs} role="tablist" aria-label="分享与发布">
              {nodeId && (
                <button
                  type="button"
                  role="tab"
                  className={styles.tab}
                  data-control-kind="card"
                  data-active={String(tab === "share")}
                  aria-selected={tab === "share"}
                  data-testid="share-tab-share"
                  onClick={() => setTab("share")}
                >
                  <span>共享</span>
                </button>
              )}
              <button
                type="button"
                role="tab"
                className={styles.tab}
                data-control-kind="card"
                data-active={String(tab === "publish")}
                aria-selected={tab === "publish"}
                data-testid="share-tab-publish"
                onClick={() => setTab("publish")}
              >
                <span>发布</span>
                {hasActivePublicShare && <span className={styles.liveDot} aria-label="已有公开链接" />}
              </button>
            </div>
          )}

          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭分享面板"
          >
            <CloseIcon />
          </button>
        </header>

        {/* 主体区域 */}
        <div
          className={styles.body}
          onFocusCapture={(event) => {
            event.target.closest(".select-pop")?.scrollIntoView({ block: "nearest" });
          }}
        >
          {advancedView && nodeId ? (
            <NodePermissionsModal
              embedded
              mode="blocksOnly"
              initialTab="blocks"
              token={token}
              nodeId={nodeId}
              onClose={onClose}
              onOpenFullMatrix={onOpenFullMatrix}
            />
          ) : (
            <>
              {error && (
                <div className={styles.errorBox} role="alert">
                  {error}
                </div>
              )}
              {notice && (
                <div className={styles.successBox} role="status">
                  {notice}
                </div>
              )}

              {tab === "share" && nodeId ? (
                loading && !permData ? (
                  <div className={styles.empty}>正在加载协作成员…</div>
                ) : !permData ? (
                  <div className={styles.empty}>暂无法读取本页成员权限</div>
                ) : (
                  <>
                    {/* 顶部单行邀请条 */}
                    {permData.viewerCanManage && (
                      <form
                        className={styles.inviteBar}
                        onSubmit={(e) => void handleInviteMember(e)}
                      >
                        <div className={styles.comboboxWrap} ref={comboboxRef}>
                          <input
                            type="text"
                            className={styles.inviteInput}
                            role="combobox"
                            aria-expanded={principalMenuOpen}
                            aria-label="搜索要邀请的成员或 Agent"
                            placeholder="添加成员或 Agent…"
                            value={principalQuery}
                            onFocus={() => setPrincipalMenuOpen(true)}
                            onKeyDown={handleComboboxKeyDown}
                            onChange={(e) => {
                              setPrincipalQuery(e.target.value);
                              setSelectedPrincipalId("");
                              setPrincipalMenuOpen(true);
                            }}
                          />
                          {principalMenuOpen && (
                            <div className={styles.principalMenu} role="listbox" aria-label="成员与 Agent 候选">
                              {filteredPrincipals.length === 0 ? (
                                <div className={styles.principalMenuEmpty}>没有匹配的成员或 Agent</div>
                              ) : (
                                filteredPrincipals.map((p, idx) => (
                                  <button
                                    key={p.id}
                                    type="button"
                                    role="option"
                                    aria-selected={selectedPrincipalId === p.id}
                                    data-active={String(idx === highlightedIdx)}
                                    className={styles.principalOption}
                                    onMouseDown={(e) => e.preventDefault()}
                                    onMouseEnter={() => setHighlightedIdx(idx)}
                                    onClick={() => {
                                      setSelectedPrincipalId(p.id);
                                      setPrincipalQuery(p.displayName);
                                      setPrincipalMenuOpen(false);
                                    }}
                                  >
                                    <span
                                      className={
                                        p.kind === "agent"
                                          ? `${styles.avatar} ${styles.avatarAgent}`
                                          : styles.avatar
                                      }
                                      aria-hidden
                                    >
                                      {initialChar(p.displayName)}
                                    </span>
                                    <span className={styles.memberInfo}>
                                      <span className={styles.memberNameLine}>
                                        <span className={styles.memberName}>{p.displayName}</span>
                                        {p.kind === "agent" && (
                                          <span className={styles.agentPill}>Agent</span>
                                        )}
                                      </span>
                                      <span className={styles.memberSub}>@{p.handle}</span>
                                    </span>
                                  </button>
                                ))
                              )}
                            </div>
                          )}
                        </div>

                        <select
                          className={styles.roleSelect}
                          aria-label="选择邀请角色"
                          value={selectedRelation}
                          onChange={(e) => setSelectedRelation(e.target.value as Relation)}
                        >
                          {availableRelationsForInvite.map((r) => (
                            <option key={r} value={r}>
                              {RELATION_LABELS[r]}
                            </option>
                          ))}
                        </select>

                        <button
                          type="submit"
                          className={styles.primaryBtn}
                          disabled={busy || (!selectedPrincipalId && filteredPrincipals.length !== 1)}
                        >
                          邀请
                        </button>
                      </form>
                    )}

                    <p className={styles.actorCounts}>
                      {formatShareActorCounts([...directMembers, ...inheritedOnlyMembers])}
                    </p>
                    {/* 页面直接成员列表（去重后每人仅出现一次） */}
                    {directMembers.length > 0 ? (
                      <ul className={styles.memberList} aria-label={`本页直接授权 · ${formatShareActorCounts(directMembers)}`}>
                        {directMembers.map((m) => {
                          const allowedRoles = permData.viewerAllowedRelations.filter(
                            (r) => !(m.kind === "agent" && (r === "owner" || r === "approver")),
                          );
                          return (
                            <li key={m.principalId} className={styles.memberRow}>
                              <span
                                className={
                                  m.kind === "agent"
                                    ? `${styles.avatar} ${styles.avatarAgent}`
                                    : styles.avatar
                                }
                                aria-hidden
                              >
                                {initialChar(m.displayName)}
                              </span>
                              <div className={styles.memberInfo}>
                                <div className={styles.memberNameLine}>
                                  <span className={styles.memberName}>{m.displayName}</span>
                                  {m.kind === "agent" && (
                                    <span className={styles.agentPill}>Agent</span>
                                  )}
                                </div>
                                <span className={styles.memberSub}>
                                  @{m.handle}
                                  {m.higherInheritedRelation
                                    ? ` · 空间继承：${RELATION_LABELS[m.higherInheritedRelation]}`
                                    : ""}
                                </span>
                              </div>
                              <div className={styles.memberActions}>
                                {permData.viewerCanManage ? (
                                  <>
                                    <select
                                      className={styles.inlineRoleSelect}
                                      aria-label={`调整 ${m.displayName} 的权限`}
                                      value={m.directRelation}
                                      disabled={busy}
                                      onChange={(e) =>
                                        void handleChangeDirectRole(
                                          m.principalId,
                                          e.target.value as Relation,
                                        )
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
                                      className={styles.revokeIconBtn}
                                      disabled={busy}
                                      title="移除此成员的页面单独授权"
                                      aria-label={`移除 ${m.displayName}`}
                                      onClick={() => void handleRevokeDirectGrant(m.grantId)}
                                    >
                                      ×
                                    </button>
                                  </>
                                ) : (
                                  <span className={styles.roleText}>
                                    {RELATION_LABELS[m.directRelation]}
                                  </span>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ) : inheritedOnlyMembers.length === 0 ? (
                      <div className={styles.mutedHint}>
                        暂未单独邀请成员，请在上方搜索并邀请协作成员或 Agent。
                      </div>
                    ) : null}

                    {/* 空间/上级继承成员折叠行（默认收起） */}
                    {inheritedOnlyMembers.length > 0 && (
                      <div className={styles.disclosureWrap}>
                        <button
                          type="button"
                          className={styles.disclosureBtn}
                          data-control-kind="card"
                          aria-expanded={inheritedExpanded}
                          data-testid="share-inherited-toggle"
                          onClick={() => setInheritedExpanded((v) => !v)}
                        >
                          <span className={styles.disclosureLeft}>
                            <SpaceUsersIcon />
                            <span className={styles.disclosureText}>
                              来自空间「{resolvedSpaceName}」 · {formatShareActorCounts(inheritedOnlyMembers)}
                            </span>
                          </span>
                          <span className={styles.disclosureChevron} aria-hidden>
                            {inheritedExpanded ? "▴" : "▾"}
                          </span>
                        </button>

                        {inheritedExpanded && (
                          <ul className={styles.memberList} aria-label="空间继承成员">
                            {inheritedOnlyMembers.map((g) => (
                              <li key={g.principalId} className={styles.memberRow}>
                                <span
                                  className={
                                    g.kind === "agent"
                                      ? `${styles.avatar} ${styles.avatarAgent}`
                                      : styles.avatar
                                  }
                                  aria-hidden
                                >
                                  {initialChar(g.displayName)}
                                </span>
                                <div className={styles.memberInfo}>
                                  <div className={styles.memberNameLine}>
                                    <span className={styles.memberName}>{g.displayName}</span>
                                    {g.kind === "agent" && (
                                      <span className={styles.agentPill}>Agent</span>
                                    )}
                                  </div>
                                  <span className={styles.memberSub}>
                                    来自{SOURCE_TYPE_LABELS[g.sourceType]}「{g.sourceTitle}」
                                  </span>
                                </div>
                                <div className={styles.memberActions}>
                                  <span className={styles.roleText}>
                                    {RELATION_LABELS[g.relation]}
                                  </span>
                                </div>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </>
                )
              ) : (
                /* === 发布标签 === */
                loading && !overview ? (
                  <div className={styles.empty}>正在加载发布配置…</div>
                ) : (
                  <>
                    {nodeId && (
                      <div className={styles.scopeSwitch} role="group" aria-label="发布范围">
                        <button
                          type="button"
                          className={styles.scopeBtn}
                          data-active={String(activeScope === "node")}
                          aria-pressed={activeScope === "node"}
                          onClick={() => setPublishScope("node")}
                        >
                          当前页面
                        </button>
                        <button
                          type="button"
                          className={styles.scopeBtn}
                          data-active={String(activeScope === "space")}
                          aria-pressed={activeScope === "space"}
                          onClick={() => setPublishScope("space")}
                        >
                          整个空间
                        </button>
                      </div>
                    )}

                    <p className={styles.publishIntro}>
                      {activeScope === "node"
                        ? "发布后，任何获得链接的人都可以只读浏览此页面。"
                        : "发布后，任何获得链接的人都可以通过目录树只读浏览整个空间。"}
                    </p>

                    {canCreateInActiveScope ? (
                      <form
                        className={styles.publishForm}
                        onSubmit={(e) => void handleCreatePublish(e)}
                      >
                        <button
                          type="submit"
                          className={styles.primaryBtnFull}
                          disabled={busy}
                        >
                          {busy ? "发布中…" : "发布到网络"}
                        </button>
                        <details className={styles.publishOptions} open={publishOptionsOpen}
                          onToggle={(event) => setPublishOptionsOpen(event.currentTarget.open)}>
                          <summary className={styles.publishOptionsSummary}>
                            <span>发布选项（密码、有效期与评论）</span>
                            {publishOptionsSummary && <span className={styles.publishOptionsMeta}>{publishOptionsSummary}</span>}
                          </summary>
                          <div className={styles.publishOptionsBody}>
                            <div className={styles.switchList}>
                              {activeScope === "node" && (
                                <SwitchRow
                                  label="包含子页面导航"
                                  checked={includeChildren}
                                  onChange={setIncludeChildren}
                                />
                              )}
                              <SwitchRow
                                label="允许访客评论"
                                checked={allowComments}
                                onChange={setAllowComments}
                              />
                              <SwitchRow
                                label="允许搜索引擎收录"
                                sublabel={password.trim() ? "设置访问密码时自动关闭" : undefined}
                                checked={password.trim() ? false : allowIndexing}
                                disabled={password.trim().length > 0}
                                onChange={setAllowIndexing}
                              />
                            </div>

                            <div className={styles.settingsGroup}>
                              <div className={styles.settingRow}>
                                <label className={styles.settingLabel} htmlFor="share-title-input">
                                  自定义标题
                                </label>
                                <input
                                  id="share-title-input"
                                  className={styles.settingInput}
                                  type="text"
                                  maxLength={120}
                                  placeholder={
                                    activeScope === "node" ? resolvedNodeTitle : resolvedSpaceName
                                  }
                                  value={title}
                                  onChange={(e) => setTitle(e.target.value)}
                                />
                              </div>

                              <div className={styles.settingRow}>
                                <label className={styles.settingLabel} htmlFor="share-password-input">
                                  访问密码
                                </label>
                                <input
                                  id="share-password-input"
                                  className={styles.settingInput}
                                  type="password"
                                  maxLength={128}
                                  placeholder="留空表示免密访问"
                                  value={password}
                                  onChange={(e) => setPassword(e.target.value)}
                                />
                              </div>

                              <Select
                                label="链接有效期"
                                value={expiryPreset}
                                options={PUBLISH_EXPIRY_OPTIONS}
                                onChange={(value) => setExpiryPreset(value as ExpiryPreset)}
                                wrapperClassName={styles.expiryField}
                              />
                            </div>
                          </div>
                        </details>
                      </form>
                    ) : (
                      <div className={styles.banner}>
                        当前账号缺少公开发布权限，仅可查看已有公开链接。
                      </div>
                    )}

                    {/* 已发布链接列表 */}
                    {currentShares.length > 0 && (
                      <section className={styles.section}>
                        <h3 className={styles.sectionTitle}>
                          已发布链接（{currentShares.length}）
                        </h3>
                        <div className={styles.list}>
                          {currentShares.map((s) => {
                            const fullUrl = `${window.location.origin}${s.urlPath}`;
                            return (
                              <div key={s.id} className={styles.card}>
                                <div className={styles.cardHead}>
                                  <span className={styles.cardTitle}>
                                    {s.title || s.targetTitle}
                                  </span>
                                  <div className={styles.pillRow}>
                                    {s.isActive ? (
                                      <span className={`${styles.pill} ${styles.pillActive}`}>
                                        已发布
                                      </span>
                                    ) : s.revokedAt ? (
                                      <span className={`${styles.pill} ${styles.pillDanger}`}>
                                        已取消
                                      </span>
                                    ) : (
                                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                                        已过期
                                      </span>
                                    )}
                                    {s.hasPassword && (
                                      <span className={`${styles.pill} ${styles.pillWarn}`}>
                                        需密码
                                      </span>
                                    )}
                                    {s.allowComments && (
                                      <span className={styles.pill}>可评论</span>
                                    )}
                                    {s.allowIndexing && !s.hasPassword && (
                                      <span className={styles.pill}>允许收录</span>
                                    )}
                                  </div>
                                </div>

                                <div className={styles.urlRow}>
                                  <input
                                    className={styles.urlReadonly}
                                    type="text"
                                    readOnly
                                    value={fullUrl}
                                    aria-label="已发布的公开链接"
                                  />
                                  <button
                                    type="button"
                                    className={styles.ghostBtn}
                                    onClick={() => copyShareLink(s)}
                                  >
                                    {copiedId === s.id ? "已复制" : "复制"}
                                  </button>
                                  <a
                                    className={styles.ghostBtn}
                                    href={s.urlPath}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                  >
                                    访问
                                  </a>
                                </div>

                                <div className={styles.metaText}>
                                  <span>访问 {s.viewCount} 次</span>
                                  <span>评论 {s.commentCount} 条</span>
                                  <span>有效期：{fmtTime(s.expiresAt)}</span>
                                </div>

                                {canCreateInActiveScope && !s.revokedAt && (
                                  <>
                                    <div className={styles.cardActions}>
                                      <button
                                        type="button"
                                        className={styles.ghostBtn}
                                        disabled={busy}
                                        onClick={() =>
                                          void handleToggleShare(s, {
                                            allowComments: !s.allowComments,
                                          })
                                        }
                                      >
                                        {s.allowComments ? "关闭评论" : "开启评论"}
                                      </button>
                                      <button
                                        type="button"
                                        className={styles.ghostBtn}
                                        disabled={busy}
                                        onClick={() =>
                                          void handleToggleShare(s, {
                                            allowIndexing: !s.allowIndexing,
                                          })
                                        }
                                      >
                                        {s.allowIndexing ? "禁止收录" : "允许收录"}
                                      </button>
                                      <button
                                        type="button"
                                        className={styles.ghostBtn}
                                        disabled={busy}
                                        onClick={() => {
                                          setPwdEditId(pwdEditId === s.id ? null : s.id);
                                          setPwdDraft("");
                                        }}
                                      >
                                        {s.hasPassword ? "修改密码" : "设密码"}
                                      </button>
                                      <button
                                        type="button"
                                        className={styles.dangerBtn}
                                        disabled={busy}
                                        onClick={() => void handleRevokeShare(s)}
                                      >
                                        取消发布
                                      </button>
                                    </div>

                                    {pwdEditId === s.id && (
                                      <div className={styles.editInline}>
                                        <input
                                          className={styles.settingInput}
                                          type="password"
                                          placeholder="输入新密码（至少 4 位）"
                                          value={pwdDraft}
                                          onChange={(e) => setPwdDraft(e.target.value)}
                                        />
                                        <button
                                          type="button"
                                          className={styles.primaryBtn}
                                          disabled={busy || pwdDraft.trim().length < 4}
                                          onClick={() => void handleSavePassword(s.id, false)}
                                        >
                                          保存
                                        </button>
                                        {s.hasPassword && (
                                          <button
                                            type="button"
                                            className={styles.ghostBtn}
                                            disabled={busy}
                                            onClick={() => void handleSavePassword(s.id, true)}
                                          >
                                            取消密码
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </section>
                    )}

                    {(initialTab === "comments" || hasActivePublicShare || comments.length > 0) && (
                      <div className={styles.disclosureWrap}>
                        <button
                          type="button"
                          className={styles.disclosureBtn}
                          data-control-kind="card"
                          aria-expanded={commentsExpanded}
                          data-testid="share-comments-toggle"
                          onClick={() => setCommentsExpanded((v) => !v)}
                        >
                          <span className={styles.disclosureLeft}>
                            <span className={styles.disclosureText}>
                              访客评论审核（{comments.length}）
                            </span>
                          </span>
                          <span className={styles.disclosureChevron} aria-hidden>
                            {commentsExpanded ? "▴" : "▾"}
                          </span>
                        </button>

                        {commentsExpanded && (
                          comments.length === 0 ? (
                            <div className={styles.empty}>暂无外部访客评论</div>
                          ) : (
                            <div className={styles.list}>
                              {comments.map((c) => (
                                <div key={c.id} className={styles.card}>
                                  <div className={styles.cardHead}>
                                    <span className={styles.cardTitle}>{c.authorName}</span>
                                    <div className={styles.pillRow}>
                                      <span className={styles.pill}>{c.nodeTitle}</span>
                                      <span
                                        className={`${styles.pill} ${
                                          c.status === "visible" ? styles.pillActive : styles.pillWarn
                                        }`}
                                      >
                                        {c.status === "visible" ? "公开展示" : "已隐藏"}
                                      </span>
                                    </div>
                                  </div>
                                  <p className={styles.commentBody}>{c.body}</p>
                                  <div className={styles.metaText}>
                                    <span>{fmtTime(c.createdAt)}</span>
                                    {c.authorContact && <span>联系：{c.authorContact}</span>}
                                  </div>
                                  {canModerate && (
                                    <div className={styles.cardActions}>
                                      {c.status === "visible" ? (
                                        <button
                                          type="button"
                                          className={styles.ghostBtn}
                                          disabled={busy}
                                          onClick={() => void handleModerateComment(c.id, "hide")}
                                        >
                                          隐藏评论
                                        </button>
                                      ) : (
                                        <button
                                          type="button"
                                          className={styles.ghostBtn}
                                          disabled={busy}
                                          onClick={() => void handleModerateComment(c.id, "show")}
                                        >
                                          恢复展示
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        className={styles.dangerBtn}
                                        disabled={busy}
                                        onClick={() => void handleModerateComment(c.id, "delete")}
                                      >
                                        删除
                                      </button>
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )
                        )}
                      </div>
                    )}
                  </>
                )
              )}
            </>
          )}
        </div>

        {/* 底部操作栏 */}
        <DialogFooter className={styles.footer}>
          {advancedView && nodeId ? (
            <>
              <button
                type="button"
                className={styles.footerTextBtn}
                onClick={() => setAdvancedView(false)}
              >
                ← 返回共享
              </button>
              {onOpenFullMatrix && (
                <button
                  type="button"
                  className={styles.copyPageBtn}
                  onClick={() => {
                    onClose();
                    onOpenFullMatrix(`node:${nodeId}`);
                  }}
                >
                  完整权限管理 ↗
                </button>
              )}
            </>
          ) : (
            <>
              <div className={styles.footerLeft}>
                <button
                  type="button"
                  className={
                    hasActivePublicShare
                      ? `${styles.accessPill} ${styles.accessPillPublic}`
                      : styles.accessPill
                  }
                  title={
                    hasActivePublicShare
                      ? "通用访问：已开启公开只读链接，点击管理发布设置"
                      : "通用访问：仅受邀与空间成员可访问，点击前往公开发布"
                  }
                  onClick={() => setTab("publish")}
                >
                  {hasActivePublicShare ? <GlobeIcon /> : <LockIcon />}
                  <span>{hasActivePublicShare ? "通用访问 · 已公开" : "通用访问 · 仅受邀"}</span>
                </button>

                {nodeId ? (
                  <button
                    type="button"
                    className={styles.footerTextBtn}
                    data-testid="share-advanced-btn"
                    onClick={() => setAdvancedView(true)}
                  >
                    <GearIcon />
                    <span>高级权限</span>
                  </button>
                ) : onOpenFullMatrix ? (
                  <button
                    type="button"
                    className={styles.footerTextBtn}
                    onClick={() => {
                      onClose();
                      onOpenFullMatrix(`space:${spaceId}`);
                    }}
                  >
                    <GearIcon />
                    <span>高级权限</span>
                  </button>
                ) : null}
              </div>

              <button
                type="button"
                className={styles.copyPageBtn}
                data-testid="share-copy-link-btn"
                onClick={copyCurrentPageLink}
              >
                <LinkIcon />
                <span>{pageCopied ? "已复制" : "复制链接"}</span>
              </button>
            </>
          )}
        </DialogFooter>
      </section>
      <ConfirmDialog
        open={confirmState !== null}
        title={confirmState?.title ?? ""}
        message={confirmState?.message ?? ""}
        confirmLabel={confirmState?.confirmLabel}
        danger
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          const action = confirmState?.onConfirm;
          setConfirmState(null);
          if (action) void action();
        }}
      />
    </>
  );
}

function SwitchRow({
  label,
  sublabel,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  sublabel?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className={styles.switchRow}>
      <div className={styles.switchLabelGroup}>
        <span className={styles.switchLabel}>{label}</span>
        {sublabel && <span className={styles.switchSub}>{sublabel}</span>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        className={styles.switchTrack}
        data-checked={String(checked)}
        onClick={() => onChange(!checked)}
      >
        <span className={styles.switchThumb} aria-hidden />
      </button>
    </div>
  );
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden>
      <line x1="3.5" y1="3.5" x2="12.5" y2="12.5" />
      <line x1="12.5" y1="3.5" x2="3.5" y2="12.5" />
    </svg>
  );
}

function SpaceUsersIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="6" cy="5.5" r="2.2" />
      <path d="M2.2 13c.4-2.1 1.9-3.3 3.8-3.3s3.4 1.2 3.8 3.3" />
      <circle cx="11.2" cy="6" r="1.7" />
      <path d="M10.5 9.9c1.5.2 2.7 1.2 3.2 3.1" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.5" />
      <path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" />
    </svg>
  );
}

function GlobeIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="8" cy="8" r="5.8" />
      <path d="M2.5 8h11M8 2.2c1.6 1.7 2.4 3.6 2.4 5.8S9.6 12.1 8 13.8C6.4 12.1 5.6 10.2 5.6 8S6.4 3.9 8 2.2Z" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l1.9-1.9a2.8 2.8 0 1 0-4-4L7.6 4.4" />
      <path d="M9.2 6.8a2.8 2.8 0 0 0-4 0L3.3 8.7a2.8 2.8 0 1 0 4 4l1.1-1.1" />
    </svg>
  );
}
