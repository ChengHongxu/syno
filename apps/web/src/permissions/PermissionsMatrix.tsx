import { EmptyState } from "@syno/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../lib/api.ts";
import { SettingsPanelShell } from "../settings/SettingsPanelShell.tsx";
import styles from "./PermissionsMatrix.module.css";

type Relation = "viewer" | "commenter" | "approver" | "editor" | "publisher" | "owner";
type TargetType = "workspace" | "space" | "node";
type ActionDecision = "allow" | "propose" | "deny";
type GovernanceTab = "defaults" | "exceptions" | "diagnose";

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

interface GrantView {
  id: string;
  subject: string;
  relation: Relation;
  object: string;
  objectType: TargetType;
  objectTitle: string;
  expiresAt: string | null;
  grantedBy: string;
  grantedByName: string;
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

interface SearchHit {
  nodeId: string;
  title: string;
  spaceId: string;
  updatedAt: string;
  snippet: string;
  blockId: string | null;
  matchIn: "title" | "body";
}

interface ExceptionRow {
  key: string;
  object: string;
  nodeId: string;
  title: string;
  nodeType: string | null;
  spaceId: string | null;
  spaceName: string;
  pathLabel: string;
  principalId: string;
  principal: MatrixPrincipal;
  relation: Relation;
  expiresAt: string | null;
  isExpiringSoon: boolean;
  grantedByName: string;
  viewerCanManage: boolean;
  viewerAllowedRelations: Relation[];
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
  owner: "所有者",
  publisher: "可发布",
  editor: "可编辑",
  approver: "可审批",
  commenter: "可评论",
  viewer: "只读",
};

const ROLE_OPTIONS_DESC: readonly Relation[] = [
  "owner",
  "publisher",
  "editor",
  "approver",
  "commenter",
  "viewer",
];

const ROLE_RANK: Record<Relation, number> = {
  owner: 6,
  publisher: 5,
  editor: 4,
  approver: 3,
  commenter: 2,
  viewer: 1,
};

const EXPIRY_OPTIONS: readonly { label: string; hours: number | undefined }[] = [
  { label: "永久有效", hours: undefined },
  { label: "24 小时", hours: 24 },
  { label: "7 天", hours: 168 },
  { label: "30 天", hours: 720 },
];

const DECISION_LABEL: Record<ActionDecision, string> = {
  allow: "直接执行",
  propose: "需提案审批",
  deny: "禁止",
};

const SCOPE_LABEL: Record<TargetType, string> = {
  workspace: "工作区",
  space: "空间",
  node: "文档",
};

const PAGE_SIZE = 15;
const EXPIRING_SOON_MS = 7 * 24 * 3600_000;
const RAW_PRINCIPAL_RE = /^(principal:)?[0-9A-HJKMNP-TV-Z]{26}$/i;

function sanitizeGranterName(
  displayName: string | null | undefined,
  grantedBy: string | null | undefined,
  principalById: ReadonlyMap<string, MatrixPrincipal>,
): string {
  for (const candidate of [displayName, grantedBy]) {
    const raw = candidate?.trim();
    if (!raw) continue;
    if (raw === "system" || raw === "bootstrap") return "系统初始化";
    const stripped = raw.replace(/^principal:/, "");
    const resolved = principalById.get(stripped);
    if (resolved) return resolved.displayName || resolved.handle;
    if (!raw.startsWith("principal:") && !RAW_PRINCIPAL_RE.test(raw)) {
      return raw;
    }
  }
  return grantedBy?.trim() ? "已移除成员" : "系统初始化";
}

function sanitizeInlineIds(
  text: string,
  principalById: ReadonlyMap<string, MatrixPrincipal>,
): string {
  return text.replace(/principal:([0-9A-HJKMNP-TV-Z]{26})/gi, (_m, id: string) => {
    const found = principalById.get(id);
    return found ? found.displayName || found.handle : "已移除成员";
  });
}

function getInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return "?";
  return clean.slice(0, 1).toUpperCase();
}

function formatExpiryMeta(expiresAt: string | null): { text: string; soon: boolean } {
  if (!expiresAt) return { text: "永久有效", soon: false };
  const diff = new Date(expiresAt).getTime() - Date.now();
  if (diff <= 0) return { text: "已过期", soon: true };
  const hours = Math.ceil(diff / 3600_000);
  if (hours < 24) return { text: `剩余 ${hours} 小时`, soon: true };
  const days = Math.ceil(diff / (24 * 3600_000));
  return { text: `剩余 ${days} 天`, soon: diff <= EXPIRING_SOON_MS };
}

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function allowedRolesForPrincipal(
  viewerAllowed: readonly Relation[],
  principalKind: MatrixPrincipal["kind"],
): Relation[] {
  return ROLE_OPTIONS_DESC.filter((rel) => {
    if (!viewerAllowed.includes(rel)) return false;
    if (principalKind === "agent" && (rel === "owner" || rel === "approver")) return false;
    return true;
  });
}

function resolveInitialTab(
  initialObject: string | null | undefined,
  initialPrincipalId: string | null | undefined,
): GovernanceTab {
  if (initialObject && initialPrincipalId) return "diagnose";
  return "defaults";
}

export default function PermissionsMatrix({
  token,
  initialObject = null,
  initialPrincipalId = null,
  onClose,
  onNavigateNode,
  onPermissionsChanged,
  embedded = false,
}: PermissionsMatrixProps) {
  const [activeTab, setActiveTab] = useState<GovernanceTab>(() =>
    resolveInitialTab(initialObject, initialPrincipalId),
  );
  const [matrix, setMatrix] = useState<GrantMatrixData | null>(null);
  const [grants, setGrants] = useState<GrantView[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);

  // ── Tab 1: 空间与工作区默认角色 ──
  const [selectedScopeObject, setSelectedScopeObject] = useState<string>(() =>
    initialObject && !initialObject.startsWith("node:") ? initialObject : "",
  );
  const [defaultTypeFilter, setDefaultTypeFilter] = useState<"all" | "human" | "agent">("all");
  const [defaultQuery, setDefaultQuery] = useState("");
  const [showAddDefault, setShowAddDefault] = useState(false);
  const [addDefaultPrincipalId, setAddDefaultPrincipalId] = useState("");
  const [addDefaultRelation, setAddDefaultRelation] = useState<Relation>("editor");
  const [addDefaultExpiry, setAddDefaultExpiry] = useState<number | undefined>(undefined);

  // ── Tab 2: 显式权限例外（万级文档分页表） ──
  const [excSpaceFilter, setExcSpaceFilter] = useState<string>("all");
  const [excPrincipalFilter, setExcPrincipalFilter] = useState<string>("all");
  const [excRoleFilter, setExcRoleFilter] = useState<string>("all");
  const [excOnlyExpiring, setExcOnlyExpiring] = useState(false);
  const [excQuery, setExcQuery] = useState("");
  const [excPage, setExcPage] = useState(1);

  const [showAddException, setShowAddException] = useState(false);
  const [excDocQuery, setExcDocQuery] = useState("");
  const [excDocHits, setExcDocHits] = useState<SearchHit[]>([]);
  const [excDocSearching, setExcDocSearching] = useState(false);
  const [excPickedDoc, setExcPickedDoc] = useState<{ nodeId: string; title: string; spaceName: string } | null>(null);
  const [excAddPrincipalId, setExcAddPrincipalId] = useState("");
  const [excAddRelation, setExcAddRelation] = useState<Relation>("editor");
  const [excAddExpiry, setExcAddExpiry] = useState<number | undefined>(undefined);

  // ── Tab 3: 权限诊断器 ──
  const [diagPrincipalId, setDiagPrincipalId] = useState<string>(initialPrincipalId ?? "");
  const [diagPrincipalQuery, setDiagPrincipalQuery] = useState("");
  const [diagObject, setDiagObject] = useState<string>(initialObject ?? "");
  const [diagDocQuery, setDiagDocQuery] = useState("");
  const [diagDocHits, setDiagDocHits] = useState<SearchHit[]>([]);
  const [diagDocSearching, setDiagDocSearching] = useState(false);
  const [explain, setExplain] = useState<GrantExplainData | null>(null);
  const [explainLoading, setExplainLoading] = useState(false);
  const [diagEditRole, setDiagEditRole] = useState<Relation | "">("");
  const [diagEditExpiry, setDiagEditExpiry] = useState<number | undefined>(undefined);

  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((text: string, error = false) => {
    setToast({ text, error });
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setActiveTab(resolveInitialTab(initialObject, initialPrincipalId));
    if (initialPrincipalId) setDiagPrincipalId(initialPrincipalId);
    if (initialObject) {
      setDiagObject(initialObject);
      if (!initialObject.startsWith("node:")) {
        setSelectedScopeObject(initialObject);
      }
    }
  }, [initialObject, initialPrincipalId]);

  const loadData = useCallback(
    async (focusObj?: string | null) => {
      try {
        const [matrixRes, listRes] = await Promise.all([
          callOp<GrantMatrixData>(
            "grant.matrix",
            {
              onlyExplicitNodes: true,
              ...(focusObj ? { focusObject: focusObj } : {}),
            },
            token,
          ),
          callOp<{ grants: GrantView[] }>("grant.list", {}, token),
        ]);
        setMatrix(matrixRes);
        setGrants(listRes.grants);

        const wsObj = `workspace:${matrixRes.workspace.id}`;
        const scopes = matrixRes.resources.filter((r) => r.type === "workspace" || r.type === "space");

        setSelectedScopeObject((prev) => {
          if (prev && scopes.some((s) => s.object === prev)) return prev;
          if (focusObj && scopes.some((s) => s.object === focusObj)) return focusObj;
          return scopes[0]?.object ?? wsObj;
        });

        setDiagPrincipalId((prev) => {
          if (prev && matrixRes.principals.some((p) => p.id === prev)) return prev;
          if (initialPrincipalId && matrixRes.principals.some((p) => p.id === initialPrincipalId)) {
            return initialPrincipalId;
          }
          const firstAgent = matrixRes.principals.find((p) => p.kind === "agent");
          const firstOther = matrixRes.principals.find((p) => p.id !== matrixRes.viewer.principalId);
          return firstAgent?.id ?? firstOther?.id ?? matrixRes.principals[0]?.id ?? "";
        });

        setDiagObject((prev) => {
          if (prev) return prev;
          if (focusObj) return focusObj;
          const firstSpace = matrixRes.resources.find((r) => r.type === "space");
          return firstSpace?.object ?? wsObj;
        });

        const firstManageableTarget = matrixRes.principals.find(
          (p) => p.id !== matrixRes.viewer.principalId && p.status === "active",
        );
        if (firstManageableTarget) {
          setAddDefaultPrincipalId((prev) =>
            prev && matrixRes.principals.some((p) => p.id === prev && p.id !== matrixRes.viewer.principalId)
              ? prev
              : firstManageableTarget.id,
          );
          setExcAddPrincipalId((prev) =>
            prev && matrixRes.principals.some((p) => p.id === prev && p.id !== matrixRes.viewer.principalId)
              ? prev
              : firstManageableTarget.id,
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : "加载权限数据失败", true);
      } finally {
        setLoading(false);
      }
    },
    [token, initialPrincipalId, showToast],
  );

  useEffect(() => {
    void loadData(initialObject);
  }, [loadData, initialObject]);

  // 独立抽屉模式下 Esc 关闭
  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [embedded, onClose]);

  const principalById = useMemo(() => {
    const map = new Map<string, MatrixPrincipal>();
    for (const p of matrix?.principals ?? []) map.set(p.id, p);
    return map;
  }, [matrix]);

  const resourceByObject = useMemo(() => {
    const map = new Map<string, MatrixResource>();
    for (const r of matrix?.resources ?? []) map.set(r.object, r);
    return map;
  }, [matrix]);

  const spaces = useMemo(
    () => (matrix?.resources ?? []).filter((r) => r.type === "space"),
    [matrix],
  );

  const spaceNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of spaces) map.set(s.id, s.title);
    return map;
  }, [spaces]);

  const scopeResources = useMemo(
    () => (matrix?.resources ?? []).filter((r) => r.type === "workspace" || r.type === "space"),
    [matrix],
  );

  const selectedScope = useMemo(
    () => scopeResources.find((r) => r.object === selectedScopeObject) ?? scopeResources[0] ?? null,
    [scopeResources, selectedScopeObject],
  );

  // 索引所有有效显式授权，便于展示人类可读授予人
  const grantMetaByPair = useMemo(() => {
    const map = new Map<string, GrantView>();
    for (const g of grants) {
      const pairKey = `${g.object}::${g.subject}`;
      const existing = map.get(pairKey);
      if (!existing || ROLE_RANK[g.relation] > ROLE_RANK[existing.relation]) {
        map.set(pairKey, g);
      }
    }
    return map;
  }, [grants]);

  // ── Tab 1 过滤后的主体列表 ──
  const filteredDefaultPrincipals = useMemo(() => {
    if (!matrix || !selectedScope) return [];
    const q = defaultQuery.trim().toLowerCase();
    const scopeTitle = selectedScope.title.toLowerCase();
    return matrix.principals.filter((p) => {
      if (defaultTypeFilter === "human" && p.kind !== "human") return false;
      if (defaultTypeFilter === "agent" && p.kind !== "agent") return false;
      if (!q) return true;
      const cell = matrix.cells[selectedScope.object]?.[p.id];
      const roleText = cell?.primaryRelation ? RELATION_LABEL[cell.primaryRelation].toLowerCase() : "";
      return (
        p.displayName.toLowerCase().includes(q) ||
        p.handle.toLowerCase().includes(q) ||
        (p.ownerName?.toLowerCase().includes(q) ?? false) ||
        roleText.includes(q) ||
        scopeTitle.includes(q)
      );
    });
  }, [matrix, selectedScope, defaultTypeFilter, defaultQuery]);

  const scopeExplicitCount = useMemo(() => {
    if (!matrix || !selectedScope) return 0;
    const rowCells = matrix.cells[selectedScope.object] ?? {};
    return Object.values(rowCells).filter((c) => c.directRelations.length > 0).length;
  }, [matrix, selectedScope]);

  // 构建节点面包屑路径
  const buildPathLabel = useCallback(
    (objectRef: string, fallbackSpaceId: string | null): string => {
      const parts: string[] = [];
      const curRes = resourceByObject.get(objectRef);
      let parentObj = curRes?.parentObject ?? null;
      let guard = 0;
      while (parentObj && guard++ < 12) {
        const parent = resourceByObject.get(parentObj);
        if (!parent) break;
        if (parent.type !== "workspace") {
          parts.unshift(parent.title);
        }
        parentObj = parent.parentObject;
      }
      if (parts.length === 0 && fallbackSpaceId) {
        const sn = spaceNameById.get(fallbackSpaceId);
        if (sn) parts.push(sn);
      }
      return parts.join(" / ") || "工作区";
    },
    [resourceByObject, spaceNameById],
  );

  // ── Tab 2 显式页面/目录权限例外行（仅统计 node: 显式授权，不扫无覆盖文档） ──
  const allExceptionRows = useMemo<ExceptionRow[]>(() => {
    if (!matrix) return [];
    const grouped = new Map<
      string,
      {
        object: string;
        nodeId: string;
        title: string;
        principalId: string;
        relation: Relation;
        expiresAt: string | null;
        grantedBy: string;
        grantedByName: string;
      }
    >();

    for (const g of grants) {
      if (g.objectType !== "node" || !g.subject.startsWith("principal:")) continue;
      const pid = g.subject.slice("principal:".length);
      if (!principalById.has(pid)) continue;
      const nodeId = g.object.slice("node:".length);
      const key = `${g.object}::${pid}`;
      const prev = grouped.get(key);
      if (!prev) {
        grouped.set(key, {
          object: g.object,
          nodeId,
          title: g.objectTitle || "未命名文档",
          principalId: pid,
          relation: g.relation,
          expiresAt: g.expiresAt,
          grantedBy: g.grantedBy,
          grantedByName: g.grantedByName,
        });
      } else {
        const stronger = ROLE_RANK[g.relation] > ROLE_RANK[prev.relation];
        let earliestExpiry = prev.expiresAt;
        if (g.expiresAt && (!earliestExpiry || g.expiresAt < earliestExpiry)) {
          earliestExpiry = g.expiresAt;
        }
        grouped.set(key, {
          ...prev,
          relation: stronger ? g.relation : prev.relation,
          grantedBy: stronger ? g.grantedBy : prev.grantedBy,
          grantedByName: stronger ? g.grantedByName : prev.grantedByName,
          expiresAt: earliestExpiry,
        });
      }
    }

    const rows: ExceptionRow[] = [];
    for (const [key, item] of grouped.entries()) {
      const principal = principalById.get(item.principalId);
      if (!principal) continue;
      const resMeta = resourceByObject.get(item.object);
      const spaceId = resMeta?.spaceId ?? null;
      const spaceName = spaceId ? spaceNameById.get(spaceId) ?? "未知空间" : "工作区";
      const expiryInfo = formatExpiryMeta(item.expiresAt);
      rows.push({
        key,
        object: item.object,
        nodeId: item.nodeId,
        title: resMeta?.title || item.title,
        nodeType: resMeta?.nodeType ?? "doc",
        spaceId,
        spaceName,
        pathLabel: buildPathLabel(item.object, spaceId),
        principalId: item.principalId,
        principal,
        relation: item.relation,
        expiresAt: item.expiresAt,
        isExpiringSoon: expiryInfo.soon,
        grantedByName: sanitizeGranterName(item.grantedByName, item.grantedBy, principalById),
        viewerCanManage: resMeta?.viewerCanManage ?? false,
        viewerAllowedRelations: resMeta?.viewerAllowedRelations ?? [],
      });
    }

    rows.sort(
      (a, b) =>
        a.spaceName.localeCompare(b.spaceName, "zh-CN") ||
        a.title.localeCompare(b.title, "zh-CN") ||
        a.principal.displayName.localeCompare(b.principal.displayName, "zh-CN"),
    );
    return rows;
  }, [matrix, grants, principalById, resourceByObject, spaceNameById, buildPathLabel]);

  const filteredExceptionRows = useMemo(() => {
    const q = excQuery.trim().toLowerCase();
    return allExceptionRows.filter((row) => {
      if (excSpaceFilter !== "all" && row.spaceId !== excSpaceFilter) return false;
      if (excPrincipalFilter !== "all" && row.principalId !== excPrincipalFilter) return false;
      if (excRoleFilter !== "all" && row.relation !== excRoleFilter) return false;
      if (excOnlyExpiring && !row.isExpiringSoon) return false;
      if (!q) return true;
      return (
        row.title.toLowerCase().includes(q) ||
        row.pathLabel.toLowerCase().includes(q) ||
        row.principal.displayName.toLowerCase().includes(q) ||
        row.principal.handle.toLowerCase().includes(q) ||
        RELATION_LABEL[row.relation].includes(q)
      );
    });
  }, [
    allExceptionRows,
    excSpaceFilter,
    excPrincipalFilter,
    excRoleFilter,
    excOnlyExpiring,
    excQuery,
  ]);

  const excTotalPages = Math.max(1, Math.ceil(filteredExceptionRows.length / PAGE_SIZE));
  const safeExcPage = Math.min(excPage, excTotalPages);
  const pagedExceptionRows = useMemo(() => {
    const start = (safeExcPage - 1) * PAGE_SIZE;
    return filteredExceptionRows.slice(start, start + PAGE_SIZE);
  }, [filteredExceptionRows, safeExcPage]);

  useEffect(() => {
    setExcPage(1);
  }, [excSpaceFilter, excPrincipalFilter, excRoleFilter, excOnlyExpiring, excQuery]);

  // ── 远程文档检索（Tab 2 添加例外） ──
  useEffect(() => {
    const q = excDocQuery.trim();
    if (!showAddException || !q) {
      setExcDocHits([]);
      setExcDocSearching(false);
      return;
    }
    let cancelled = false;
    setExcDocSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await callOp<{ hits: SearchHit[] }>("search", { query: q, limit: 20 }, token);
        if (!cancelled) setExcDocHits(res.hits);
      } catch {
        if (!cancelled) setExcDocHits([]);
      } finally {
        if (!cancelled) setExcDocSearching(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [excDocQuery, showAddException, token]);

  // ── 远程文档检索（Tab 3 权限诊断器） ──
  useEffect(() => {
    const q = diagDocQuery.trim();
    if (activeTab !== "diagnose" || !q) {
      setDiagDocHits([]);
      setDiagDocSearching(false);
      return;
    }
    let cancelled = false;
    setDiagDocSearching(true);
    const timer = window.setTimeout(async () => {
      try {
        const res = await callOp<{ hits: SearchHit[] }>("search", { query: q, limit: 20 }, token);
        if (!cancelled) setDiagDocHits(res.hits);
      } catch {
        if (!cancelled) setDiagDocHits([]);
      } finally {
        if (!cancelled) setDiagDocSearching(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [diagDocQuery, activeTab, token]);

  // ── Tab 3 实时加载 grant.explain ──
  const loadExplain = useCallback(
    async (principalId: string, objectRef: string) => {
      if (!principalId || !objectRef) return;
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
        setDiagEditRole(data.cell.directPrimary ?? "");
        setDiagEditExpiry(undefined);
      } catch (err) {
        setExplain(null);
        showToast(err instanceof Error ? err.message : "加载权限诊断结果失败", true);
      } finally {
        setExplainLoading(false);
      }
    },
    [token, showToast],
  );

  useEffect(() => {
    if (activeTab !== "diagnose") return;
    if (!diagPrincipalId || !diagObject) return;
    void loadExplain(diagPrincipalId, diagObject);
  }, [activeTab, diagPrincipalId, diagObject, loadExplain]);

  // ── 统一写操作：设置角色 / 撤销授权 ──
  const handleSetRole = useCallback(
    async (
      principal: MatrixPrincipal,
      objectRef: string,
      relation: Relation,
      expiresInHours?: number,
      busyId?: string,
    ) => {
      const key = busyId ?? `${objectRef}::${principal.id}`;
      setSavingKey(key);
      try {
        await callOp(
          "grant.create",
          {
            subject: `principal:${principal.id}`,
            relation,
            object: objectRef,
            replaceExisting: true,
            ...(expiresInHours ? { expiresInHours } : {}),
          },
          token,
        );
        showToast(`已将「${principal.displayName}」的角色更新为「${RELATION_LABEL[relation]}」`);
        await loadData(objectRef);
        if (activeTab === "diagnose" && diagPrincipalId === principal.id && diagObject === objectRef) {
          await loadExplain(principal.id, objectRef);
        }
        onPermissionsChanged?.();
      } catch (err) {
        showToast(err instanceof Error ? err.message : "更新权限失败", true);
      } finally {
        setSavingKey(null);
      }
    },
    [token, showToast, loadData, activeTab, diagPrincipalId, diagObject, loadExplain, onPermissionsChanged],
  );

  const handleRevokeGrant = useCallback(
    async (principal: MatrixPrincipal, objectRef: string, busyId?: string) => {
      const key = busyId ?? `${objectRef}::${principal.id}`;
      setSavingKey(key);
      try {
        await callOp(
          "grant.revoke",
          {
            subject: `principal:${principal.id}`,
            object: objectRef,
          },
          token,
        );
        showToast(`已撤销「${principal.displayName}」在该对象的显式授权`);
        await loadData(objectRef);
        if (activeTab === "diagnose" && diagPrincipalId === principal.id && diagObject === objectRef) {
          await loadExplain(principal.id, objectRef);
        }
        onPermissionsChanged?.();
      } catch (err) {
        showToast(err instanceof Error ? err.message : "撤销授权失败", true);
      } finally {
        setSavingKey(null);
      }
    },
    [token, showToast, loadData, activeTab, diagPrincipalId, diagObject, loadExplain, onPermissionsChanged],
  );

  const jumpToDiagnose = useCallback((principalId: string, objectRef: string) => {
    setDiagPrincipalId(principalId);
    setDiagObject(objectRef);
    setActiveTab("diagnose");
  }, []);

  // ── 候选主体（排除自己） ──
  const assignablePrincipals = useMemo(
    () =>
      (matrix?.principals ?? []).filter(
        (p) => p.id !== matrix?.viewer.principalId && p.status === "active",
      ),
    [matrix],
  );

  const addDefaultPrincipal = principalById.get(addDefaultPrincipalId) ?? null;
  const addDefaultAllowedRoles = useMemo(() => {
    if (!selectedScope || !addDefaultPrincipal) return [] as Relation[];
    return allowedRolesForPrincipal(selectedScope.viewerAllowedRelations, addDefaultPrincipal.kind);
  }, [selectedScope, addDefaultPrincipal]);

  useEffect(() => {
    if (addDefaultAllowedRoles.length > 0 && !addDefaultAllowedRoles.includes(addDefaultRelation)) {
      setAddDefaultRelation(addDefaultAllowedRoles[0]!);
    }
  }, [addDefaultAllowedRoles, addDefaultRelation]);

  const excAddPrincipal = principalById.get(excAddPrincipalId) ?? null;
  const excAddAllowedRoles = useMemo(() => {
    if (!excAddPrincipal) return [] as Relation[];
    const baseAllowed: Relation[] = ["owner", "publisher", "editor", "approver", "commenter", "viewer"];
    return allowedRolesForPrincipal(baseAllowed, excAddPrincipal.kind);
  }, [excAddPrincipal]);

  useEffect(() => {
    if (excAddAllowedRoles.length > 0 && !excAddAllowedRoles.includes(excAddRelation)) {
      setExcAddRelation(excAddAllowedRoles[0]!);
    }
  }, [excAddAllowedRoles, excAddRelation]);

  const filteredDiagPrincipals = useMemo(() => {
    const list = matrix?.principals ?? [];
    const q = diagPrincipalQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.handle.toLowerCase().includes(q) ||
        (p.ownerName?.toLowerCase().includes(q) ?? false),
    );
  }, [matrix, diagPrincipalQuery]);

  const quickDiagResources = useMemo(() => {
    const list = matrix?.resources ?? [];
    const seen = new Set<string>();
    const out: MatrixResource[] = [];
    for (const r of list) {
      if (seen.has(r.object)) continue;
      seen.add(r.object);
      out.push(r);
    }
    return out;
  }, [matrix]);

  const tabOrder: readonly GovernanceTab[] = ["defaults", "exceptions", "diagnose"];
  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setActiveTab(tabOrder[(idx + 1) % tabOrder.length]!);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setActiveTab(tabOrder[(idx - 1 + tabOrder.length) % tabOrder.length]!);
    }
  };

  const handleSubmitAddDefault = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedScope || !addDefaultPrincipal) return;
    await handleSetRole(
      addDefaultPrincipal,
      selectedScope.object,
      addDefaultRelation,
      addDefaultExpiry,
      "add-default",
    );
    setShowAddDefault(false);
    setAddDefaultExpiry(undefined);
  };

  const handleSubmitAddException = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!excPickedDoc || !excAddPrincipal) return;
    await handleSetRole(
      excAddPrincipal,
      `node:${excPickedDoc.nodeId}`,
      excAddRelation,
      excAddExpiry,
      "add-exception",
    );
    setShowAddException(false);
    setExcPickedDoc(null);
    setExcDocQuery("");
    setExcDocHits([]);
    setExcAddExpiry(undefined);
    setExcPage(1);
  };

  const diagDirectDirty = Boolean(
    explain &&
      ((diagEditRole !== (explain.cell.directPrimary ?? "")) ||
        (diagEditRole !== "" && diagEditExpiry !== undefined)),
  );

  const handleApplyDiagChange = async () => {
    if (!explain) return;
    if (diagEditRole === "") {
      if (explain.cell.directRelations.length > 0) {
        await handleRevokeGrant(explain.principal, explain.resource.object, "diag-save");
      }
      return;
    }
    await handleSetRole(
      explain.principal,
      explain.resource.object,
      diagEditRole,
      diagEditExpiry,
      "diag-save",
    );
  };

  return (
    <SettingsPanelShell
      embedded={embedded}
      drawer={!embedded}
      label="权限与授权中心"
      className={`${styles.container} ${embedded ? styles.containerEmbedded : ""}`}
      onClose={onClose}
    >
      {/* ── 顶栏 ── */}
      <header className={styles.header}>
        <div className={styles.headerMeta}>
          <h2 className={styles.headerTitle}>权限与授权</h2>
          <p className={styles.headerSub}>
            {matrix
              ? `${matrix.workspace.name} · 管理工作区与空间默认角色、单页权限例外与即时权限诊断`
              : "管理工作区与空间默认角色、单页权限例外与即时权限诊断"}
          </p>
        </div>
        {!embedded && (
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭权限与授权中心"
            title="关闭"
          >
            <CloseIcon />
          </button>
        )}
      </header>

      {/* ── 三段式子导航栏 + 右侧主操作 ── */}
      <div className={styles.tabBar}>
        <div className={styles.tabList} role="tablist" aria-label="权限治理视图">
          <button
            type="button"
            role="tab"
            id="perm-tab-defaults"
            data-testid="perm-tab-defaults"
            aria-selected={activeTab === "defaults"}
            aria-controls="perm-panel-defaults"
            className={styles.subTab}
            onClick={() => {
              setActiveTab("defaults");
              setShowAddException(false);
            }}
            onKeyDown={(e) => handleTabKeyDown(e, 0)}
          >
            空间与工作区默认角色
          </button>
          <button
            type="button"
            role="tab"
            id="perm-tab-exceptions"
            data-testid="perm-tab-exceptions"
            aria-selected={activeTab === "exceptions"}
            aria-controls="perm-panel-exceptions"
            className={styles.subTab}
            onClick={() => {
              setActiveTab("exceptions");
              setShowAddDefault(false);
            }}
            onKeyDown={(e) => handleTabKeyDown(e, 1)}
          >
            <span>显式权限例外</span>
            {allExceptionRows.length > 0 && (
              <span className={styles.tabCount}>{allExceptionRows.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            id="perm-tab-diagnose"
            data-testid="perm-tab-diagnose"
            aria-selected={activeTab === "diagnose"}
            aria-controls="perm-panel-diagnose"
            className={styles.subTab}
            onClick={() => {
              setActiveTab("diagnose");
              setShowAddDefault(false);
              setShowAddException(false);
            }}
            onKeyDown={(e) => handleTabKeyDown(e, 2)}
          >
            权限诊断器
          </button>
        </div>

        <div className={styles.tabBarRight}>
          {activeTab === "defaults" && (
            <button
              type="button"
              className={showAddDefault ? styles.secondaryBtn : styles.primaryBtn}
              disabled={!selectedScope?.viewerCanManage || assignablePrincipals.length === 0}
              title={
                !selectedScope?.viewerCanManage
                  ? "仅当前范围所有者可添加授权"
                  : assignablePrincipals.length === 0
                    ? "暂无其他可授权成员"
                    : "为当前工作区或空间添加成员授权"
              }
              onClick={() => setShowAddDefault((v) => !v)}
            >
              {showAddDefault ? (
                "收起表单"
              ) : (
                <>
                  <PlusIcon />
                  <span>添加授权</span>
                </>
              )}
            </button>
          )}
          {activeTab === "exceptions" && (
            <button
              type="button"
              className={showAddException ? styles.secondaryBtn : styles.primaryBtn}
              disabled={assignablePrincipals.length === 0 || matrix?.viewer.kind === "agent"}
              title={
                matrix?.viewer.kind === "agent"
                  ? "Agent 不能修改授权"
                  : assignablePrincipals.length === 0
                    ? "暂无其他可授权成员"
                    : "为任意文档或目录添加独立权限例外"
              }
              onClick={() => setShowAddException((v) => !v)}
            >
              {showAddException ? (
                "收起表单"
              ) : (
                <>
                  <PlusIcon />
                  <span>添加页面例外</span>
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {/* ── 操作反馈横幅 ── */}
      {toast && (
        <div className={styles.toastBar} data-error={toast.error ? "true" : "false"} role="status">
          <span className={styles.toastText}>{toast.text}</span>
          <button
            type="button"
            className={styles.toastDismiss}
            onClick={() => setToast(null)}
            aria-label="关闭提示"
          >
            知道了
          </button>
        </div>
      )}

      {/* ── 主内容区 ── */}
      {loading || !matrix ? (
        <div className={styles.loadingState}>正在加载权限治理配置…</div>
      ) : (
        <div className={styles.body} data-testid="permissions-loaded">
          {/* ═══════════════════════════════════════════════════════════════
              Tab 1: 空间与工作区默认角色
             ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "defaults" && selectedScope && (
            <section
              id="perm-panel-defaults"
              role="tabpanel"
              aria-labelledby="perm-tab-defaults"
              className={styles.sectionPane}
              data-testid="permissions-default-section"
            >
              {/* 筛选栏 */}
              <div className={styles.filterBar}>
                <div className={styles.filterGroup}>
                  <select
                    aria-label="选择作用范围"
                    className={styles.selectControl}
                    value={selectedScope.object}
                    onChange={(e) => {
                      setSelectedScopeObject(e.target.value);
                      setShowAddDefault(false);
                    }}
                  >
                    {scopeResources.map((res) => (
                      <option key={res.object} value={res.object}>
                        {res.type === "workspace"
                          ? `工作区默认 · ${res.title}`
                          : `空间 · ${res.title}`}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="筛选主体类型"
                    className={styles.selectControl}
                    value={defaultTypeFilter}
                    onChange={(e) => setDefaultTypeFilter(e.target.value as "all" | "human" | "agent")}
                  >
                    <option value="all">全部主体</option>
                    <option value="human">人类成员</option>
                    <option value="agent">仅 Agent</option>
                  </select>
                </div>

                <div className={styles.searchWrap}>
                  <span className={styles.searchIcon} aria-hidden="true">
                    <SearchIcon />
                  </span>
                  <input
                    type="search"
                    className={styles.searchInput}
                    value={defaultQuery}
                    onChange={(e) => setDefaultQuery(e.target.value)}
                    placeholder="搜索成员、Agent 或空间…"
                    aria-label="筛选成员、Agent 或空间"
                  />
                </div>
              </div>

              {/* 折叠式「+ 添加授权」内联表单 */}
              {showAddDefault && (
                <form className={styles.inlineForm} onSubmit={handleSubmitAddDefault}>
                  <div className={styles.inlineFormHeader}>
                    <span className={styles.inlineFormTitle}>
                      为「{selectedScope.title}」授予默认角色
                    </span>
                    <span className={styles.inlineFormHint}>
                      将在该{SCOPE_LABEL[selectedScope.type]}下生效并向子文档继承
                    </span>
                  </div>
                  <div className={styles.inlineFormRow}>
                    <select
                      aria-label="选择被授权主体"
                      className={styles.selectControlWide}
                      value={addDefaultPrincipalId}
                      onChange={(e) => setAddDefaultPrincipalId(e.target.value)}
                    >
                      {assignablePrincipals.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.displayName}（@{p.handle}
                          {p.kind === "agent" ? " · Agent" : ""}）
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="选择授予角色"
                      className={styles.selectControl}
                      value={addDefaultRelation}
                      onChange={(e) => setAddDefaultRelation(e.target.value as Relation)}
                    >
                      {addDefaultAllowedRoles.map((rel) => (
                        <option key={rel} value={rel}>
                          {RELATION_LABEL[rel]}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="选择授权有效期"
                      className={styles.selectControl}
                      value={addDefaultExpiry ?? ""}
                      onChange={(e) =>
                        setAddDefaultExpiry(e.target.value ? Number(e.target.value) : undefined)
                      }
                    >
                      {EXPIRY_OPTIONS.map((opt) => (
                        <option key={opt.label} value={opt.hours ?? ""}>
                          {opt.label}
                        </option>
                      ))}
                    </select>

                    <div className={styles.inlineFormActions}>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={() => setShowAddDefault(false)}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className={styles.primaryBtn}
                        disabled={
                          savingKey === "add-default" ||
                          !addDefaultPrincipal ||
                          addDefaultAllowedRoles.length === 0
                        }
                      >
                        {savingKey === "add-default" ? "保存中…" : "确认授予"}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {/* 范围概览条 */}
              <div className={styles.summaryRow}>
                <span className={styles.summaryLabel}>
                  <ScopeIcon type={selectedScope.type} />
                  <span>
                    {selectedScope.type === "workspace" ? "工作区默认" : "空间"}：{selectedScope.title}
                  </span>
                </span>
                <span className={styles.summaryMeta}>
                  共 {filteredDefaultPrincipals.length} 位主体 · {scopeExplicitCount} 项本级显式授权
                </span>
              </div>

              {/* 成员与默认角色列表 */}
              {filteredDefaultPrincipals.length === 0 ? (
                <EmptyState className={styles.emptyBox}>
                  没有匹配的成员或 Agent，请调整筛选条件。
                </EmptyState>
              ) : (
                <div className={styles.listCard} role="table" aria-label="默认角色列表">
                  <div className={`${styles.defaultGrid} ${styles.tableHead}`} role="row">
                    <div role="columnheader">成员 / Agent</div>
                    <div role="columnheader">生效来源</div>
                    <div role="columnheader">权限角色</div>
                    <div role="columnheader" className={styles.colRight}>
                      操作
                    </div>
                  </div>

                  {filteredDefaultPrincipals.map((principal) => {
                    const cell = matrix.cells[selectedScope.object]?.[principal.id];
                    const isSelf = principal.id === matrix.viewer.principalId;
                    const rowKey = `${selectedScope.object}::${principal.id}`;
                    const isBusy = savingKey === rowKey;
                    const allowedRoles = allowedRolesForPrincipal(
                      selectedScope.viewerAllowedRelations,
                      principal.kind,
                    );
                    const canEditRow =
                      selectedScope.viewerCanManage && !isSelf && allowedRoles.length > 0 && !isBusy;
                    const directPrimary = cell?.directPrimary ?? null;
                    const hasDirect = (cell?.directRelations.length ?? 0) > 0;
                    const grantMeta = grantMetaByPair.get(
                      `${selectedScope.object}::principal:${principal.id}`,
                    );
                    const granterLabel = grantMeta
                      ? sanitizeGranterName(grantMeta.grantedByName, grantMeta.grantedBy, principalById)
                      : null;
                    const expiryInfo = formatExpiryMeta(cell?.directExpiresAt ?? null);
                    const highlighted = Boolean(
                      initialPrincipalId && principal.id === initialPrincipalId,
                    );

                    let sourceText = "无显式授权";
                    if (cell?.statusBlocked) {
                      sourceText = "主体已暂停，权限已冻结";
                    } else if (cell?.source === "direct") {
                      sourceText = granterLabel ? `由 ${granterLabel} 显式授予` : "本级显式设置";
                    } else if (cell?.source === "both" && cell.inheritedFrom) {
                      sourceText = `本级显式 · 另继承自${cell.inheritedFrom.title}`;
                    } else if (cell?.source === "inherited" && cell.inheritedFrom) {
                      sourceText = `继承自${SCOPE_LABEL[cell.inheritedFrom.type]}「${cell.inheritedFrom.title}」`;
                    }

                    const noneOptionLabel =
                      cell?.inheritedFrom && !hasDirect
                        ? `继承（${RELATION_LABEL[cell.inheritedFrom.relation]}）`
                        : "无显式授权";

                    return (
                      <div
                        key={principal.id}
                        role="row"
                        className={`${styles.defaultGrid} ${styles.tableRow}`}
                        data-highlighted={highlighted ? "true" : "false"}
                      >
                        <div role="cell" className={styles.principalCell}>
                          <span
                            className={styles.avatar}
                            data-kind={principal.kind}
                            aria-hidden="true"
                          >
                            {getInitials(principal.displayName || principal.handle)}
                          </span>
                          <div className={styles.principalInfo}>
                            <div className={styles.principalNameRow}>
                              <span className={styles.principalName}>{principal.displayName}</span>
                              {principal.kind === "agent" && (
                                <span className={styles.agentBadge}>Agent</span>
                              )}
                              {principal.kind === "service" && (
                                <span className={styles.neutralBadge}>服务</span>
                              )}
                              {isSelf && <span className={styles.neutralBadge}>我</span>}
                              {principal.status !== "active" && (
                                <span className={styles.dangerBadge}>已暂停</span>
                              )}
                            </div>
                            <div className={styles.principalSub}>
                              @{principal.handle}
                              {principal.kind === "agent" && principal.ownerName
                                ? ` · 负责人：${principal.ownerName}`
                                : ""}
                            </div>
                          </div>
                        </div>

                        <div role="cell" className={styles.sourceCell}>
                          <span className={styles.sourceMain}>{sourceText}</span>
                          {hasDirect && cell?.directExpiresAt && (
                            <span
                              className={styles.expiryTag}
                              data-soon={expiryInfo.soon ? "true" : "false"}
                            >
                              {expiryInfo.text}
                            </span>
                          )}
                        </div>

                        <div role="cell" className={styles.roleCell}>
                          <select
                            aria-label={`${principal.displayName} 的权限角色`}
                            className={styles.roleSelect}
                            value={directPrimary ?? ""}
                            disabled={!canEditRow}
                            title={
                              isSelf
                                ? "不能修改自身权限"
                                : !selectedScope.viewerCanManage
                                  ? "仅所有者可修改授权"
                                  : "切换该主体在当前范围的角色"
                            }
                            onChange={(e) => {
                              const nextVal = e.target.value as Relation | "";
                              if (!nextVal) {
                                if (hasDirect) {
                                  void handleRevokeGrant(principal, selectedScope.object, rowKey);
                                }
                              } else {
                                void handleSetRole(
                                  principal,
                                  selectedScope.object,
                                  nextVal,
                                  undefined,
                                  rowKey,
                                );
                              }
                            }}
                          >
                            <option value="">{noneOptionLabel}</option>
                            {ROLE_OPTIONS_DESC.map((rel) => {
                              const agentBlocked =
                                principal.kind === "agent" &&
                                (rel === "owner" || rel === "approver");
                              const disallowed =
                                agentBlocked || !selectedScope.viewerAllowedRelations.includes(rel);
                              if (disallowed && rel !== directPrimary) return null;
                              return (
                                <option key={rel} value={rel} disabled={disallowed}>
                                  {RELATION_LABEL[rel]}
                                </option>
                              );
                            })}
                          </select>
                        </div>

                        <div role="cell" className={styles.actionsCell}>
                          <button
                            type="button"
                            className={styles.rowActionBtn}
                            onClick={() => jumpToDiagnose(principal.id, selectedScope.object)}
                          >
                            诊断
                          </button>
                          <button
                            type="button"
                            className={styles.rowDangerBtn}
                            disabled={!hasDirect || !canEditRow}
                            title={
                              !hasDirect
                                ? "当前范围无显式授权可撤销"
                                : isSelf
                                  ? "不能撤销自身权限"
                                  : "撤销本级显式授权"
                            }
                            onClick={() =>
                              void handleRevokeGrant(principal, selectedScope.object, rowKey)
                            }
                          >
                            撤销
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* ═══════════════════════════════════════════════════════════════
              Tab 2: 显式权限例外（万级文档可扩展分页表）
             ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "exceptions" && (
            <section
              id="perm-panel-exceptions"
              role="tabpanel"
              aria-labelledby="perm-tab-exceptions"
              className={styles.sectionPane}
              data-testid="permissions-exceptions-section"
            >
              {/* 多维筛选条 */}
              <div className={styles.filterBar}>
                <div className={styles.filterGroup}>
                  <select
                    aria-label="按空间筛选"
                    className={styles.selectControl}
                    value={excSpaceFilter}
                    onChange={(e) => setExcSpaceFilter(e.target.value)}
                  >
                    <option value="all">全部空间</option>
                    {spaces.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.title}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="按主体筛选"
                    className={styles.selectControl}
                    value={excPrincipalFilter}
                    onChange={(e) => setExcPrincipalFilter(e.target.value)}
                  >
                    <option value="all">全部主体</option>
                    {matrix.principals.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.displayName}
                        {p.kind === "agent" ? "（Agent）" : ""}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label="按角色筛选"
                    className={styles.selectControl}
                    value={excRoleFilter}
                    onChange={(e) => setExcRoleFilter(e.target.value)}
                  >
                    <option value="all">全部角色</option>
                    {ROLE_OPTIONS_DESC.map((rel) => (
                      <option key={rel} value={rel}>
                        {RELATION_LABEL[rel]}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={excOnlyExpiring}
                    className={styles.toggleBtn}
                    data-active={excOnlyExpiring ? "true" : "false"}
                    onClick={() => setExcOnlyExpiring((v) => !v)}
                  >
                    仅即将过期
                  </button>
                </div>

                <div className={styles.searchWrap}>
                  <span className={styles.searchIcon} aria-hidden="true">
                    <SearchIcon />
                  </span>
                  <input
                    type="search"
                    className={styles.searchInput}
                    value={excQuery}
                    onChange={(e) => setExcQuery(e.target.value)}
                    placeholder="搜索页面名称、路径或主体…"
                    aria-label="搜索显式例外文档或主体"
                  />
                </div>
              </div>

              {/* 折叠式「+ 添加页面例外」表单 */}
              {showAddException && (
                <form className={styles.inlineForm} onSubmit={handleSubmitAddException}>
                  <div className={styles.inlineFormHeader}>
                    <span className={styles.inlineFormTitle}>添加文档 / 目录显式权限例外</span>
                    <span className={styles.inlineFormHint}>
                      支持按标题或正文关键词远程检索全库文档
                    </span>
                  </div>

                  <div className={styles.docSearchBlock}>
                    {excPickedDoc ? (
                      <div className={styles.pickedDocChip}>
                        <span className={styles.pickedDocText}>
                          <DocIcon />
                          <span>{excPickedDoc.title}</span>
                          <span className={styles.pickedDocSpace}>{excPickedDoc.spaceName}</span>
                        </span>
                        <button
                          type="button"
                          className={styles.rowActionBtn}
                          onClick={() => setExcPickedDoc(null)}
                        >
                          重新选择
                        </button>
                      </div>
                    ) : (
                      <div className={styles.remoteSearchWrap}>
                        <input
                          type="search"
                          className={styles.remoteSearchInput}
                          value={excDocQuery}
                          onChange={(e) => setExcDocQuery(e.target.value)}
                          placeholder="输入文档关键词搜索目标页面…"
                          aria-label="搜索要添加权限例外的文档"
                        />
                        {excDocQuery.trim() && (
                          <div className={styles.searchHitsBox} role="listbox" aria-label="文档检索结果">
                            {excDocSearching ? (
                              <div className={styles.searchHitsEmpty}>正在检索文档…</div>
                            ) : excDocHits.length === 0 ? (
                              <div className={styles.searchHitsEmpty}>未找到匹配文档</div>
                            ) : (
                              excDocHits.map((hit) => (
                                <button
                                  key={hit.nodeId}
                                  type="button"
                                  role="option"
                                  aria-selected={false}
                                  className={styles.searchHitOption}
                                  onClick={() => {
                                    setExcPickedDoc({
                                      nodeId: hit.nodeId,
                                      title: hit.title || "未命名文档",
                                      spaceName: spaceNameById.get(hit.spaceId) ?? "工作区",
                                    });
                                    setExcDocQuery("");
                                    setExcDocHits([]);
                                  }}
                                >
                                  <span className={styles.hitTitle}>{hit.title || "未命名文档"}</span>
                                  <span className={styles.hitSpace}>
                                    {spaceNameById.get(hit.spaceId) ?? "工作区"}
                                  </span>
                                </button>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  <div className={styles.inlineFormRow}>
                    <select
                      aria-label="选择例外主体"
                      className={styles.selectControlWide}
                      value={excAddPrincipalId}
                      onChange={(e) => setExcAddPrincipalId(e.target.value)}
                    >
                      {assignablePrincipals.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.displayName}（@{p.handle}
                          {p.kind === "agent" ? " · Agent" : ""}）
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="选择例外角色"
                      className={styles.selectControl}
                      value={excAddRelation}
                      onChange={(e) => setExcAddRelation(e.target.value as Relation)}
                    >
                      {excAddAllowedRoles.map((rel) => (
                        <option key={rel} value={rel}>
                          {RELATION_LABEL[rel]}
                        </option>
                      ))}
                    </select>

                    <select
                      aria-label="选择例外有效期"
                      className={styles.selectControl}
                      value={excAddExpiry ?? ""}
                      onChange={(e) =>
                        setExcAddExpiry(e.target.value ? Number(e.target.value) : undefined)
                      }
                    >
                      {EXPIRY_OPTIONS.map((opt) => (
                        <option key={opt.label} value={opt.hours ?? ""}>
                          {opt.label}
                        </option>
                      ))}
                    </select>

                    <div className={styles.inlineFormActions}>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        onClick={() => setShowAddException(false)}
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        className={styles.primaryBtn}
                        disabled={
                          savingKey === "add-exception" ||
                          !excPickedDoc ||
                          !excAddPrincipal ||
                          excAddAllowedRoles.length === 0
                        }
                      >
                        {savingKey === "add-exception" ? "添加中…" : "确认添加"}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {/* 例外清单概览 */}
              <div className={styles.summaryRow}>
                <span className={styles.summaryLabel}>
                  仅展示已配置显式覆盖的页面与目录（纯继承文档自动省略）
                </span>
                <span className={styles.countBadge}>
                  共 {filteredExceptionRows.length} 条例外
                </span>
              </div>

              {/* 分页表 */}
              {allExceptionRows.length === 0 ? (
                <EmptyState className={styles.emptyBox}>
                  当前工作区暂无页面级显式权限例外，所有文档均沿空间与工作区默认角色继承。
                </EmptyState>
              ) : filteredExceptionRows.length === 0 ? (
                <EmptyState className={styles.emptyBox}>
                  没有匹配的显式权限例外，请调整筛选条件。
                </EmptyState>
              ) : (
                <>
                  <div className={styles.listCard} role="table" aria-label="显式权限例外列表">
                    <div className={`${styles.exceptionGrid} ${styles.tableHead}`} role="row">
                      <div role="columnheader">页面 / 目录</div>
                      <div role="columnheader">主体</div>
                      <div role="columnheader">权限角色</div>
                      <div role="columnheader">来源 / 过期时间</div>
                      <div role="columnheader" className={styles.colRight}>
                        操作
                      </div>
                    </div>

                    {pagedExceptionRows.map((row) => {
                      const isSelf = row.principalId === matrix.viewer.principalId;
                      const isBusy = savingKey === row.key;
                      const allowedRoles = allowedRolesForPrincipal(
                        row.viewerAllowedRelations,
                        row.principal.kind,
                      );
                      const canEdit =
                        row.viewerCanManage && !isSelf && allowedRoles.length > 0 && !isBusy;
                      const expiryInfo = formatExpiryMeta(row.expiresAt);

                      return (
                        <div
                          key={row.key}
                          role="row"
                          className={`${styles.exceptionGrid} ${styles.tableRow}`}
                        >
                          <div role="cell" className={styles.docCell}>
                            <button
                              type="button"
                              className={styles.docLinkBtn}
                              title={`打开「${row.title}」`}
                              onClick={() => {
                                if (onNavigateNode) {
                                  onNavigateNode(row.nodeId);
                                } else {
                                  jumpToDiagnose(row.principalId, row.object);
                                }
                              }}
                            >
                              <DocIcon />
                              <span className={styles.docTitleText}>{row.title}</span>
                            </button>
                            <span className={styles.docPathText}>{row.pathLabel}</span>
                          </div>

                          <div role="cell" className={styles.compactPrincipalCell}>
                            <span
                              className={styles.avatarSm}
                              data-kind={row.principal.kind}
                              aria-hidden="true"
                            >
                              {getInitials(row.principal.displayName || row.principal.handle)}
                            </span>
                            <div className={styles.compactPrincipalMeta}>
                              <span className={styles.compactPrincipalName}>
                                {row.principal.displayName}
                              </span>
                              {row.principal.kind === "agent" && (
                                <span className={styles.agentBadge}>Agent</span>
                              )}
                            </div>
                          </div>

                          <div role="cell" className={styles.roleCell}>
                            <select
                              aria-label={`${row.title} 上 ${row.principal.displayName} 的权限角色`}
                              className={styles.roleSelectCompact}
                              value={row.relation}
                              disabled={!canEdit}
                              onChange={(e) => {
                                const nextRel = e.target.value as Relation;
                                void handleSetRole(
                                  row.principal,
                                  row.object,
                                  nextRel,
                                  undefined,
                                  row.key,
                                );
                              }}
                            >
                              {ROLE_OPTIONS_DESC.map((rel) => {
                                const agentBlocked =
                                  row.principal.kind === "agent" &&
                                  (rel === "owner" || rel === "approver");
                                const disallowed =
                                  agentBlocked || !row.viewerAllowedRelations.includes(rel);
                                if (disallowed && rel !== row.relation) return null;
                                return (
                                  <option key={rel} value={rel} disabled={disallowed}>
                                    {RELATION_LABEL[rel]}
                                  </option>
                                );
                              })}
                            </select>
                          </div>

                          <div role="cell" className={styles.sourceCell}>
                            <span className={styles.sourceMain}>由 {row.grantedByName} 授予</span>
                            <span
                              className={styles.expiryTag}
                              data-soon={expiryInfo.soon ? "true" : "false"}
                            >
                              {expiryInfo.text}
                            </span>
                          </div>

                          <div role="cell" className={styles.actionsCell}>
                            <button
                              type="button"
                              className={styles.rowActionBtn}
                              onClick={() => jumpToDiagnose(row.principalId, row.object)}
                            >
                              诊断
                            </button>
                            <button
                              type="button"
                              className={styles.rowDangerBtn}
                              disabled={!canEdit}
                              title={
                                isSelf
                                  ? "不能撤销自身权限"
                                  : !row.viewerCanManage
                                    ? "仅所有者可撤销例外授权"
                                    : "撤销此页面例外授权"
                              }
                              onClick={() =>
                                void handleRevokeGrant(row.principal, row.object, row.key)
                              }
                            >
                              撤销
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* 分页控制栏 */}
                  <div className={styles.paginationBar}>
                    <span className={styles.paginationInfo}>
                      第 {safeExcPage} / {excTotalPages} 页 · 每页 {PAGE_SIZE} 条 · 共{" "}
                      {filteredExceptionRows.length} 条
                    </span>
                    <div className={styles.paginationBtns}>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        disabled={safeExcPage <= 1}
                        onClick={() => setExcPage((p) => Math.max(1, p - 1))}
                      >
                        上一页
                      </button>
                      <button
                        type="button"
                        className={styles.secondaryBtn}
                        disabled={safeExcPage >= excTotalPages}
                        onClick={() => setExcPage((p) => Math.min(excTotalPages, p + 1))}
                      >
                        下一页
                      </button>
                    </div>
                  </div>
                </>
              )}
            </section>
          )}

          {/* ═══════════════════════════════════════════════════════════════
              Tab 3: 权限诊断器（主体 × 文档即时诊断）
             ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "diagnose" && (
            <section
              id="perm-panel-diagnose"
              role="tabpanel"
              aria-labelledby="perm-tab-diagnose"
              className={styles.sectionPane}
              data-testid="permissions-diagnose-section"
            >
              {/* 双选择器卡片 */}
              <div className={styles.pickerGrid}>
                <div className={styles.pickerCard}>
                  <label className={styles.pickerLabel} htmlFor="diag-principal-select">
                    ① 选择诊断主体
                  </label>
                  {matrix.principals.length > 6 && (
                    <input
                      type="search"
                      className={styles.pickerInput}
                      value={diagPrincipalQuery}
                      onChange={(e) => setDiagPrincipalQuery(e.target.value)}
                      placeholder="按姓名或账号过滤主体…"
                      aria-label="过滤诊断主体"
                    />
                  )}
                  <select
                    id="diag-principal-select"
                    aria-label="选择诊断主体"
                    className={styles.pickerSelect}
                    value={diagPrincipalId}
                    onChange={(e) => setDiagPrincipalId(e.target.value)}
                  >
                    {filteredDiagPrincipals.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.displayName}（@{p.handle}
                        {p.kind === "agent" ? " · Agent" : ""}）
                      </option>
                    ))}
                  </select>
                </div>

                <div className={styles.pickerCard}>
                  <label className={styles.pickerLabel} htmlFor="diag-doc-search">
                    ② 搜索目标文档或快捷选择范围
                  </label>
                  <div className={styles.remoteSearchWrap}>
                    <input
                      id="diag-doc-search"
                      type="search"
                      className={styles.pickerInput}
                      value={diagDocQuery}
                      onChange={(e) => setDiagDocQuery(e.target.value)}
                      placeholder="输入关键词远程检索任意文档…"
                      aria-label="搜索诊断目标文档"
                    />
                    {diagDocQuery.trim() && (
                      <div className={styles.searchHitsBox} role="listbox" aria-label="目标文档结果">
                        {diagDocSearching ? (
                          <div className={styles.searchHitsEmpty}>正在检索文档…</div>
                        ) : diagDocHits.length === 0 ? (
                          <div className={styles.searchHitsEmpty}>未找到匹配文档</div>
                        ) : (
                          diagDocHits.map((hit) => (
                            <button
                              key={hit.nodeId}
                              type="button"
                              role="option"
                              aria-selected={diagObject === `node:${hit.nodeId}`}
                              className={styles.searchHitOption}
                              onClick={() => {
                                setDiagObject(`node:${hit.nodeId}`);
                                setDiagDocQuery("");
                                setDiagDocHits([]);
                              }}
                            >
                              <span className={styles.hitTitle}>{hit.title || "未命名文档"}</span>
                              <span className={styles.hitSpace}>
                                {spaceNameById.get(hit.spaceId) ?? "工作区"}
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                  <select
                    aria-label="快捷选择工作区、空间或已授权文档"
                    className={styles.pickerSelect}
                    value={quickDiagResources.some((r) => r.object === diagObject) ? diagObject : ""}
                    onChange={(e) => {
                      if (e.target.value) setDiagObject(e.target.value);
                    }}
                  >
                    {!quickDiagResources.some((r) => r.object === diagObject) && explain && (
                      <option value="">
                        当前文档 · {explain.resource.title}
                      </option>
                    )}
                    {quickDiagResources.map((r) => (
                      <option key={r.object} value={r.object}>
                        {SCOPE_LABEL[r.type]} · {r.title}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* 诊断结果 */}
              {explainLoading ? (
                <div className={styles.loadingState}>正在计算权限继承链与可执行动作…</div>
              ) : !explain ? (
                <EmptyState className={styles.emptyBox}>
                  请选择主体与目标文档，系统将实时解析生效角色与完整继承链。
                </EmptyState>
              ) : (
                <div className={styles.diagStack} data-testid="permissions-diagnose-card">
                  {/* 1. 生效角色大卡片 */}
                  <div className={styles.verdictCard}>
                    <div className={styles.verdictTop}>
                      <div className={styles.verdictIdentity}>
                        <span
                          className={styles.avatar}
                          data-kind={explain.principal.kind}
                          aria-hidden="true"
                        >
                          {getInitials(explain.principal.displayName || explain.principal.handle)}
                        </span>
                        <div className={styles.verdictMeta}>
                          <div className={styles.verdictPair}>
                            <span className={styles.verdictPrincipal}>
                              {explain.principal.displayName}
                            </span>
                            {explain.principal.kind === "agent" && (
                              <span className={styles.agentBadge}>Agent</span>
                            )}
                            <span className={styles.verdictArrow} aria-hidden="true">
                              →
                            </span>
                            <span className={styles.verdictTarget}>
                              {SCOPE_LABEL[explain.resource.type]}「{explain.resource.title}」
                            </span>
                          </div>
                          <div className={styles.verdictExplain}>
                            {explain.cell.statusBlocked
                              ? "该主体已被暂停或吊销，全部操作已即时拦截。"
                              : explain.cell.source === "direct"
                                ? "生效权限来自当前对象上的显式授权。"
                                : explain.cell.source === "inherited" && explain.cell.inheritedFrom
                                  ? `生效权限继承自${SCOPE_LABEL[explain.cell.inheritedFrom.type]}「${explain.cell.inheritedFrom.title}」（${RELATION_LABEL[explain.cell.inheritedFrom.relation]}）。`
                                  : explain.cell.source === "both" && explain.cell.inheritedFrom
                                    ? `本级已显式配置「${explain.cell.directPrimary ? RELATION_LABEL[explain.cell.directPrimary] : "授权"}」，并同时继承自${SCOPE_LABEL[explain.cell.inheritedFrom.type]}「${explain.cell.inheritedFrom.title}」。`
                                    : "沿工作区至当前文档整条继承链均未授予权限。"}
                          </div>
                        </div>
                      </div>

                      <div
                        className={styles.verdictRoleBox}
                        data-blocked={explain.cell.statusBlocked ? "true" : "false"}
                        data-has-role={explain.cell.primaryRelation ? "true" : "false"}
                      >
                        <span className={styles.verdictRoleCaption}>最终生效角色</span>
                        <span className={styles.verdictRoleValue}>
                          {explain.cell.statusBlocked
                            ? "已冻结"
                            : explain.cell.primaryRelation
                              ? RELATION_LABEL[explain.cell.primaryRelation]
                              : "无访问权限"}
                        </span>
                      </div>
                    </div>

                    {/* 一键改角色 / 撤销 / 打开文档 */}
                    <div className={styles.verdictToolbar}>
                      {explain.manageability.canManage ? (
                        <div className={styles.verdictEditGroup}>
                          <select
                            aria-label="修改该对象本级显式角色"
                            className={styles.selectControl}
                            value={diagEditRole}
                            onChange={(e) => setDiagEditRole(e.target.value as Relation | "")}
                          >
                            <option value="">无本级显式授权（仅继承）</option>
                            {ROLE_OPTIONS_DESC.map((rel) => {
                              const allowed = explain.manageability.allowedRelations.includes(rel);
                              if (!allowed && rel !== diagEditRole) return null;
                              return (
                                <option key={rel} value={rel} disabled={!allowed}>
                                  {RELATION_LABEL[rel]}
                                </option>
                              );
                            })}
                          </select>

                          {diagEditRole !== "" && (
                            <select
                              aria-label="修改授权有效期"
                              className={styles.selectControl}
                              value={diagEditExpiry ?? ""}
                              onChange={(e) =>
                                setDiagEditExpiry(
                                  e.target.value ? Number(e.target.value) : undefined,
                                )
                              }
                            >
                              {EXPIRY_OPTIONS.map((opt) => (
                                <option key={opt.label} value={opt.hours ?? ""}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          )}

                          <button
                            type="button"
                            className={styles.primaryBtn}
                            disabled={!diagDirectDirty || savingKey === "diag-save"}
                            onClick={() => void handleApplyDiagChange()}
                          >
                            {savingKey === "diag-save" ? "保存中…" : "应用变更"}
                          </button>

                          {explain.cell.directRelations.length > 0 && (
                            <button
                              type="button"
                              className={styles.rowDangerBtn}
                              disabled={savingKey === "diag-save"}
                              onClick={() =>
                                void handleRevokeGrant(
                                  explain.principal,
                                  explain.resource.object,
                                  "diag-save",
                                )
                              }
                            >
                              撤销本级授权
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className={styles.readonlyHint}>
                          {explain.manageability.disabledReason ?? "当前身份仅可查看此权限诊断结果"}
                        </span>
                      )}

                      {explain.resource.type === "node" && onNavigateNode && (
                        <button
                          type="button"
                          className={styles.secondaryBtn}
                          onClick={() => onNavigateNode(explain.resource.id)}
                        >
                          打开文档
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 2. 可执行动作清单 */}
                  <div className={styles.diagCard}>
                    <div className={styles.diagCardHeader}>
                      <h3 className={styles.diagCardTitle}>可执行动作清单</h3>
                      <span className={styles.diagCardSub}>
                        综合评估角色权限、Agent 信任等级与文档审阅保护
                      </span>
                    </div>
                    <ul className={styles.actionGrid}>
                      {explain.actions.map((act) => (
                        <li key={act.key} className={styles.actionItem} data-decision={act.decision}>
                          <div className={styles.actionItemTop}>
                            <span className={styles.actionItemLeft}>
                              <span
                                className={styles.decisionIcon}
                                data-decision={act.decision}
                                aria-hidden="true"
                              >
                                {act.decision === "allow" ? (
                                  <CheckIcon />
                                ) : act.decision === "propose" ? (
                                  <ClockIcon />
                                ) : (
                                  <CrossIcon />
                                )}
                              </span>
                              <span className={styles.actionItemLabel}>{act.label}</span>
                            </span>
                            <span className={styles.decisionPill} data-decision={act.decision}>
                              {DECISION_LABEL[act.decision]}
                            </span>
                          </div>
                          <p className={styles.actionItemReason}>
                            {sanitizeInlineIds(act.reason, principalById)}
                          </p>
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* 3. 完整继承链时间线 */}
                  <div className={styles.diagCard}>
                    <div className={styles.diagCardHeader}>
                      <h3 className={styles.diagCardTitle}>完整继承链溯源</h3>
                      <span className={styles.diagCardSub}>
                        自工作区向下逐级计算并汇总生效权限
                      </span>
                    </div>
                    <ol className={styles.timeline}>
                      {explain.chain.map((step, index) => (
                        <li
                          key={step.object}
                          className={styles.timelineStep}
                          data-contributes={step.contributesEffective ? "true" : "false"}
                          data-target={step.isTarget ? "true" : "false"}
                        >
                          <div className={styles.timelineRail} aria-hidden="true">
                            <span
                              className={styles.timelineDot}
                              data-active={step.contributesEffective ? "true" : "false"}
                            />
                            {index < explain.chain.length - 1 && (
                              <span className={styles.timelineLine} />
                            )}
                          </div>
                          <div className={styles.timelineContent}>
                            <div className={styles.timelineTop}>
                              <span className={styles.timelineScope}>
                                {SCOPE_LABEL[step.type]}
                              </span>
                              <span className={styles.timelineTitle}>{step.title}</span>
                              {step.isTarget && (
                                <span className={styles.neutralBadge}>当前目标</span>
                              )}
                              {step.contributesEffective && (
                                <span className={styles.effectiveBadge}>生效来源</span>
                              )}
                            </div>
                            {step.grants.length > 0 ? (
                              <div className={styles.timelineGrants}>
                                {step.grants.map((g) => {
                                  const granter = sanitizeGranterName(
                                    g.grantedByName,
                                    g.grantedBy,
                                    principalById,
                                  );
                                  const exp = g.expiresAt
                                    ? ` · 到期 ${formatShortDate(g.expiresAt)}`
                                    : " · 永久有效";
                                  return (
                                    <span key={g.id} className={styles.timelineGrantItem}>
                                      {RELATION_LABEL[g.relation]}（由 {granter} 授予{exp}）
                                    </span>
                                  );
                                })}
                              </div>
                            ) : (
                              <div className={styles.timelineEmpty}>无本级显式授权（沿上级透传）</div>
                            )}
                          </div>
                        </li>
                      ))}
                    </ol>
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </SettingsPanelShell>
  );
}

/* ── 单色线性 SVG 图标 ── */

function CloseIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5L14 14" />
    </svg>
  );
}

function ScopeIcon({ type }: { type: TargetType }) {
  if (type === "workspace") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <rect x="2" y="2.5" width="12" height="11" rx="2" />
        <path d="M2 6.5h12M6 6.5v7" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.8h4.5A1.5 1.5 0 0 1 14 6.3v5.2a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" />
    </svg>
  );
}

function DocIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 2.2h5.5L13 5.7v8.1H4a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z" />
      <path d="M9.5 2.2v3.5H13M5.5 8.5h5M5.5 11h3.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3l2 1.2" />
    </svg>
  );
}

function CrossIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
    </svg>
  );
}
