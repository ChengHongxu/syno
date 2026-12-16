import { SettingsPanelShell } from "../settings/SettingsPanelShell.tsx";
import { useEffect, useRef, useState } from "react";
import { Badge, Button, Checkbox, Select, Tabs, type TabOption } from "@syno/ui";
import { DatePickerPopover } from "../editor/collection/DatePickerPopover.tsx";
import { OPERATION_RISK_LEVELS as RISK_CLASS_META, SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { useOpQuery } from "../state/queryStore.ts";
import { resolveImportSpace } from "./import-target.ts";
import { authHeaders } from "../lib/api.ts";
import { XIcon } from "../components/icons.tsx";
import styles from "./PortabilityModal.module.css";

interface NotionImportResult {
  ok: true;
  rootNodeId: string | null;
  stats: {
    docs: number;
    collections: number;
    records: number;
    attachments: number;
    linkedRefs: number;
    skipped: number;
  };
  warnings: string[];
}

interface SystemOpsStatus {
  pgVersion: string;
  nodeVersion: string;
  migrations: {
    appVersion: string;
    currentVersion: string | null;
    latestVersion: string | null;
    totalMigrations: number;
    appliedCount: number;
    pending: string[];
    drifted: Array<{ name: string }>;
    compatibleWithApp: boolean;
    aheadOfApp: boolean;
  };
  backwardCompatLint: {
    ok: boolean;
    issueCount: number;
  };
  workspaceCounts: {
    docs: number;
    collections: number;
    records: number;
    changes: number;
    files: number;
    filesBytes: number;
    activeShares: number;
  };
  backups: {
    dir: string;
    count: number;
    latest: { name: string; sizeBytes: number; mtime: string } | null;
  };
  commands: {
    backup: string;
    verifyBackup: string;
    restore: string;
    upgrade: string;
    upgradeDocker: string;
  };
}

export interface PortabilityModalProps {
  token: string;
  spaceId: string | null;
  spaceName: string;
  spaces?: Array<{ id: string; name: string; archivedAt?: string | null }>;
  initialTab?: PortabilityTab | "import";
  onClose: () => void;
  onImported: (rootNodeId: string | null, targetSpaceId: string) => void;
  onPickVault?: (targetSpaceId: string) => void;
  busyImport?: boolean;
  embedded?: boolean;
  hideTabs?: boolean;
}

type PortabilityTab = "export" | "notion" | "ops" | "audit";

const DATA_TABS: TabOption<PortabilityTab>[] = [
  { value: "notion", label: "导入" },
  { value: "export", label: "全库导出" },
];
const STANDALONE_TABS: TabOption<PortabilityTab>[] = [
  ...DATA_TABS,
  { value: "ops", label: "备份与升级" },
  { value: "audit", label: "审计导出" },
];

function UploadCloudIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 14.9A7 7 0 1 1 15.7 8h1.8a4.5 4.5 0 0 1 2.5 8.2" />
      <path d="M12 12v9" />
      <path d="m8 16 4-4 4 4" />
    </svg>
  );
}

function ObsidianSourceIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="12 2 19 8 16 21 8 21 5 8 12 2" />
      <path d="M12 2v19" />
      <path d="m5 8 7 4 7-4" />
    </svg>
  );
}

function NotionZipSourceIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <path d="M10 12h1v6" />
      <path d="M10 12l4 6v-6" />
    </svg>
  );
}

function MarkdownFolderIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      <path d="M8 13h8" />
      <path d="M8 16h5" />
    </svg>
  );
}

function CalendarMiniIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={styles.dateIcon}>
      <rect x="3" y="4" width="18" height="18" rx="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

export function PortabilityModal({
  token,
  spaceId,
  spaceName,
  spaces: initialSpaces,
  initialTab = "export",
  onClose,
  onImported,
  onPickVault,
  busyImport = false,
  embedded = false,
  hideTabs = false,
}: PortabilityModalProps) {
  const [tab, setTab] = useState<PortabilityTab>(initialTab === "import" ? "notion" : initialTab);
  const spaceQuery = useOpQuery<{ spaces: NonNullable<PortabilityModalProps["spaces"]> }>("space.list", {}, token);
  const [targetId, setTargetId] = useState<string | null>(null);
  const importSpaces = spaceQuery.data?.spaces ?? initialSpaces ?? (spaceId ? [{ id: spaceId, name: spaceName || spaceId }] : []);
  const { spaces: activeSpaces, target: importTarget } = resolveImportSpace(importSpaces, targetId, spaceId);

  useEffect(() => {
    setTab(initialTab === "import" ? "notion" : initialTab);
    setError(null);
  }, [initialTab]);

  // 导出状态
  const [exportScope, setExportScope] = useState<"workspace" | "space">("workspace");
  const [blockIds, setBlockIds] = useState<"referenced" | "all" | "none">("referenced");
  const [exporting, setExporting] = useState(false);
  const [exportDone, setExportDone] = useState<string | null>(null);

  // 导入状态
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [createRoot, setCreateRoot] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<NotionImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const folderTargetRef = useRef<string | null>(null);
  const [folderProgress, setFolderProgress] = useState("");
  const [folderResult, setFolderResult] = useState<{ summary: string; warnings: string[] }>();
  const importBusy = importing || busyImport;

  // 备份与升级运维状态
  const [opsStatus, setOpsStatus] = useState<SystemOpsStatus | null>(null);
  const [opsLoading, setOpsLoading] = useState(false);
  const [auditCheck, setAuditCheck] = useState<{ ok: boolean; checked: number; brokenAt?: string } | null>(null);
  const [verifyingAudit, setVerifyingAudit] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  // 审计导出状态
  const [dateField, setDateField] = useState<{ edge: "from" | "to"; anchor: HTMLButtonElement } | null>(null);
  useEffect(() => {
    if (!dateField) return;
    const picker = document.querySelector<HTMLElement>('[data-testid="date-picker-popover"]');
    picker?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }, [dateField]);
  const [auditFormat, setAuditFormat] = useState<"jsonl" | "csv">("jsonl");
  const [auditFrom, setAuditFrom] = useState("");
  const [auditTo, setAuditTo] = useState("");
  const [auditOpFilter, setAuditOpFilter] = useState("");
  const [auditMinRisk, setAuditMinRisk] = useState("");
  const [auditExporting, setAuditExporting] = useState(false);
  const [auditDone, setAuditDone] = useState<string | null>(null);

  useEffect(() => {
    if (tab !== "ops") return;
    let cancelled = false;
    setOpsLoading(true);
    setError(null);
    fetch("/api/system/status", {
      headers: authHeaders(token),
      credentials: "include",
    })
      .then(async (r) => {
        const data = (await r.json()) as SystemOpsStatus & { error?: { message?: string } };
        if (!r.ok) throw new Error(data.error?.message ?? `读取运维状态失败（HTTP ${r.status}）`);
        if (!cancelled) setOpsStatus(data);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "读取运维状态失败");
      })
      .finally(() => {
        if (!cancelled) setOpsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, token]);

  async function handleVerifyAudit() {
    setVerifyingAudit(true);
    setError(null);
    try {
      const res = await fetch("/api/system/verify-audit", {
        method: "POST",
        headers: authHeaders(token),
        credentials: "include",
      });
      const data = (await res.json()) as {
        ok: boolean;
        checked: number;
        brokenAt?: string;
        error?: { message?: string };
      };
      if (!res.ok) throw new Error(data.error?.message ?? `校验失败（HTTP ${res.status}）`);
      setAuditCheck(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : "审计链校验失败");
    } finally {
      setVerifyingAudit(false);
    }
  }

  async function copyCommand(key: string, cmd: string) {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(key);
      window.setTimeout(() => setCopiedCmd((cur) => (cur === key ? null : cur)), 1600);
    } catch {
      setError("无法复制命令，请手动选中并复制。");
    }
  }

  async function handleExportAudit() {
    setAuditExporting(true);
    setError(null);
    setAuditDone(null);
    try {
      const params = new URLSearchParams({ format: auditFormat });
      if (auditFrom) params.set("from", new Date(auditFrom).toISOString());
      if (auditTo) params.set("to", new Date(auditTo).toISOString());
      if (auditOpFilter.trim()) params.set("op", auditOpFilter.trim());
      if (auditMinRisk) params.set("minRisk", auditMinRisk);
      const res = await fetch(`/api/export/audit?${params.toString()}`, {
        headers: authHeaders(token),
        credentials: "include",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(err?.error?.message ?? `审计导出失败（HTTP ${res.status}）`);
      }
      const blob = await res.blob();
      const cd = res.headers.get("content-disposition") ?? "";
      const nameMatch = cd.match(/filename\*=UTF-8''([^;]+)/i);
      const filename = nameMatch?.[1]
        ? decodeURIComponent(nameMatch[1])
        : `syno-audit-${new Date().toISOString().slice(0, 10)}.${auditFormat}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      const kb = Math.max(1, Math.round(blob.size / 1024));
      setAuditDone(`已下载「${filename}」（约 ${kb} KB）`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "审计导出失败");
    } finally {
      setAuditExporting(false);
    }
  }

  async function handleExport() {
    setExporting(true);
    setError(null);
    setExportDone(null);
    try {
      const params = new URLSearchParams({ blockIds });
      if (exportScope === "space" && spaceId) params.set("spaceId", spaceId);
      const res = await fetch(`/api/export/workspace.zip?${params.toString()}`, {
        method: "GET",
        headers: authHeaders(token),
        credentials: "include",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(err?.error?.message ?? `导出失败（HTTP ${res.status}）`);
      }
      const blob = await res.blob();
      const cd = res.headers.get("content-disposition") ?? "";
      const nameMatch = cd.match(/filename\*=UTF-8''([^;]+)/i);
      const filename = nameMatch?.[1]
        ? decodeURIComponent(nameMatch[1])
        : `syno-export-${new Date().toISOString().slice(0, 10)}.zip`;

      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);

      const kb = Math.max(1, Math.round(blob.size / 1024));
      setExportDone(`已生成并开始下载「${filename}」（约 ${kb} KB）`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "全库导出失败");
    } finally {
      setExporting(false);
    }
  }

  async function handleImportNotion() {
    const targetSpaceId = importTarget?.id;
    if (importBusy || !targetSpaceId) return;
    if (!selectedFile) {
      setError("请先选择 Notion 导出的 .zip 压缩包");
      return;
    }
    setImporting(true);
    setError(null);
    setImportResult(null);
    setFolderResult(undefined);
    try {
      const params = new URLSearchParams({
        spaceId: targetSpaceId,
        fileName: selectedFile.name,
        createRoot: String(createRoot),
      });
      const buf = await selectedFile.arrayBuffer();
      const res = await fetch(`/api/import/notion?${params.toString()}`, {
        method: "POST",
        headers: {
          ...authHeaders(token),
          "content-type": "application/zip",
        },
        credentials: "include",
        body: buf,
      });
      const data = (await res.json()) as NotionImportResult & {
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(data.error?.message ?? `导入失败（HTTP ${res.status}）`);
      }
      setImportResult(data);
      setSelectedFile(null);
      onImported(data.rootNodeId, targetSpaceId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Notion 导入失败");
    } finally {
      setImporting(false);
    }
  }

  function pickFolder() {
    const targetSpaceId = importTarget?.id;
    if (!targetSpaceId || importBusy) return;
    if (onPickVault) {
      onPickVault(targetSpaceId);
      return;
    }
    folderTargetRef.current = targetSpaceId;
    folderRef.current?.click();
  }

  async function handleImportFolder(files: File[], targetSpaceId: string) {
    if (!files.length || importBusy) return;
    setImporting(true);
    setError(null);
    setImportResult(null);
    setFolderResult(undefined);
    setFolderProgress("正在读取文件夹…");
    try {
      const { importVault } = await import("../lib/doc-io.ts");
      const { imported, skipped, warned } = await importVault(files, targetSpaceId, token,
        (done, total) => setFolderProgress(`正在导入 ${done}/${total}…`));
      setFolderResult({
        summary: `已导入 ${imported.length} 篇文档 · 跳过 ${skipped.length} 个文件 · ${warned.length} 篇有转换提示`,
        warnings: [
          ...skipped.map(({ path, reason }) => `${path} · ${reason}`),
          ...warned.map(({ path, warnings }) => `${path} · ${warnings.map(({ message }) => message).join("；")}`),
        ],
      });
      onImported(imported[0]?.id ?? null, targetSpaceId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法导入文件夹。");
    } finally {
      setFolderProgress("");
      setImporting(false);
    }
  }

  function handlePickedZipFile(file: File | null) {
    if (!file || importBusy || !importTarget) return;
    if (!file.name.toLowerCase().endsWith(".zip")) {
      setError("仅支持拖拽或选择 Notion 导出的 .zip 压缩包；本地文件夹请点击下方来源卡片导入");
      return;
    }
    setSelectedFile(file);
    setImportResult(null);
    setError(null);
  }

  const tabMeta: Record<PortabilityTab, { title: string; subtitle: string }> = {
    export: {
      title: "全库导出",
      subtitle: "以开放格式带走全部知识资产（Markdown、CSV、无损 JSON 与原始附件）",
    },
    notion: {
      title: "导入",
      subtitle: "从 Obsidian、Notion 或本地 Markdown 文件夹导入内容。",
    },
    ops: {
      title: "备份与升级",
      subtitle: "查看实例运行状态、最近一次备份和审计完整性",
    },
    audit: {
      title: "审计导出",
      subtitle: `导出当前${WORKSPACE_LABEL}全部变更审计记录（JSONL / CSV），仅${WORKSPACE_LABEL}所有者可操作`,
    },
  };

  const hasAuditFilters = Boolean(auditFrom || auditTo || auditOpFilter.trim() || auditMinRisk);

  return (
    <SettingsPanelShell
      embedded={embedded}
      onClose={onClose}
      drawer
      label={embedded ? tabMeta[tab].title : "数据导入与导出"}
      className={embedded ? `${styles.drawer} ${styles.drawerEmbedded}` : styles.drawer}
    >
      {!embedded && (
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>{hideTabs ? tabMeta[tab].title : "数据导入与导出"}</h2>
            <p className={styles.subtitle}>
              {hideTabs
                ? tabMeta[tab].subtitle
                : "开放格式带走全部知识资产，或一键迁入外部笔记"}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭数据导入与导出"
          >
            <XIcon size={16} />
          </button>
        </div>
      )}

      {!hideTabs && (
        <div className={styles.tabs}>
          <Tabs<PortabilityTab> aria-label="数据导入与导出" options={embedded ? DATA_TABS : STANDALONE_TABS} value={tab}
            onChange={(next) => { setTab(next); setError(null); setDateField(null); }} />
        </div>
      )}

      <div className={styles.body}>
        {embedded && (
          <header className={styles.pageIntro}>
            <h2 className={styles.pageTitle}>{tabMeta[tab].title}</h2>
            <p className={styles.pageDesc}>{tabMeta[tab].subtitle}</p>
          </header>
        )}

        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}

        {/* ── 全库导出 ── */}
        {tab === "export" && (
          <div className={styles.sectionStack}>
            <div className={styles.kvList}>
              <div className={styles.kvRow}>
                <Select label="导出范围" helperText={`打包整个${WORKSPACE_LABEL}或仅导出当前${SPACE_LABEL}。`}
                  value={spaceId ? exportScope : "workspace"} onChange={(value) => setExportScope(value as typeof exportScope)} options={[
                    { value: "workspace", label: `整个${WORKSPACE_LABEL}（全部可访问${SPACE_LABEL}）` },
                    ...(spaceId ? [{ value: "space", label: `仅当前${SPACE_LABEL}（${spaceName || spaceId}）` }] : []),
                  ]} />
              </div>
              <div className={styles.kvRow}>
                <Select label="Markdown 块 ID 注释" helperText="控制导出的 Markdown 中是否保留块级引用定位注释。"
                  value={blockIds} onChange={(value) => setBlockIds(value as typeof blockIds)} options={[
                    { value: "referenced", label: "仅被引用的块保留注释（推荐）" },
                    { value: "all", label: "每块均附带块 ID 注释" },
                    { value: "none", label: "标准 Markdown（无注释）" },
                  ]} />
              </div>

              <div className={styles.kvRow}>
                <div className={styles.kvInfo}>
                  <span className={styles.kvLabel}>包含内容与权限</span>
                  <span className={styles.kvHint}>严格遵循当前账号的读写与块级脱敏权限</span>
                </div>
                <div className={styles.metaPills}>
                  <Badge>Markdown / CSV</Badge>
                  <Badge>无损 JSON</Badge>
                  <Badge>原始附件</Badge>
                </div>
              </div>
            </div>

            <details className={styles.disclosure}>
              <summary className={styles.disclosureSummary}>
                <span>查看导出包目录结构</span>
                <span className={styles.disclosureCaret} aria-hidden="true">▾</span>
              </summary>
              <pre className={styles.treeList}>{`syno-export-<workspace>.zip
├── manifest.json          # 导出清单与数量统计
├── markdown/<空间>/       # 层级目录 .md 文档与数据库 .csv / .schema.json
├── json/                  # 无损 nodes.json / spaces.json / edges.json / files.json
└── attachments/           # 原始图片与附件字节（Markdown 已改写为相对路径）`}</pre>
            </details>

            <div className={styles.actionRow}>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={exporting}
                onClick={() => void handleExport()}
              >
                {exporting ? "正在打包导出…" : "下载全库导出包（.zip）"}
              </button>
            </div>

            {exportDone && (
              <div className={styles.resultBox} role="status">
                <p className={styles.resultTitle}>✓ {exportDone}</p>
              </div>
            )}
          </div>
        )}

        {/* ── 工作区导入（统一 Obsidian / Notion ZIP / Markdown 文件夹） ── */}
        {tab === "notion" && (
          <div className={styles.sectionStack}>
            <Select label={`目标${SPACE_LABEL}`} value={importTarget?.id ?? ""}
              placeholder={spaceQuery.loading ? `正在加载${SPACE_LABEL}…` : `暂无活跃${SPACE_LABEL}`}
              options={activeSpaces.map((space) => ({ value: space.id, label: space.name }))}
              disabled={importBusy || !activeSpaces.length}
              onChange={(value) => setTargetId(String(value))} />
            {Boolean(spaceQuery.error) && <p className={styles.mutedNote} role="alert">无法刷新目标{SPACE_LABEL}列表。</p>}
            <input type="file" hidden multiple ref={(input) => {
              input?.setAttribute("webkitdirectory", "");
              folderRef.current = input;
            }} onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              const targetSpaceId = folderTargetRef.current;
              folderTargetRef.current = null;
              event.currentTarget.value = "";
              if (targetSpaceId) void handleImportFolder(files, targetSpaceId);
            }} />
            {folderProgress && <p className={styles.mutedNote} role="status">{folderProgress}</p>}
            <input
              ref={fileRef}
              type="file"
              accept=".zip,application/zip"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0] ?? null;
                handlePickedZipFile(f);
                e.target.value = "";
              }}
            />

            <div className={styles.importBlock}>
              <h3 className={styles.subHeading}>上传导出包</h3>
              <button
                type="button"
                data-control-kind="card"
                className={styles.dropzone}
                disabled={importBusy || !importTarget}
                data-dragging={dragging ? "true" : undefined}
                onClick={() => fileRef.current?.click()}
                onDragEnter={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={(e) => {
                  if (e.currentTarget === e.target) setDragging(false);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files?.[0] ?? null;
                  handlePickedZipFile(f);
                }}
              >
                <span className={styles.dropIcon}>
                  <UploadCloudIcon />
                </span>
                <span className={styles.dropTitle}>
                  {selectedFile
                    ? `已选择：${selectedFile.name}`
                    : "将 Notion 导出包 (.zip) 拖放到此处，或点击选择文件"}
                </span>
                <span className={styles.dropHint}>
                  {selectedFile
                    ? `${Math.max(1, Math.round(selectedFile.size / 1024))} KB${importTarget ? ` · 目标${SPACE_LABEL} ${importTarget.name}` : ""}`
                    : `支持 Markdown & CSV 导出包 · 单包上限 32MB · 自动还原层级、数据库与双链`}
                </span>
              </button>

              {selectedFile && (
                <div className={styles.importConfirmBar}>
                  <label className={styles.checkLabel}>
                    <Checkbox
                      disabled={importBusy}
                      checked={createRoot}
                      onChange={(e) => setCreateRoot(e.target.checked)}
                    />
                    <span>创建「Notion 导入」根目录归纳内容</span>
                  </label>
                  <div className={styles.btnRow}>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={importBusy || !importTarget}
                      onClick={() => {
                        setSelectedFile(null);
                        setError(null);
                      }}
                    >
                      清除
                    </button>
                    <button
                      type="button"
                      className={styles.primaryBtn}
                      disabled={importBusy || !importTarget}
                      onClick={() => void handleImportNotion()}
                    >
                      {importing ? "正在解析并导入…" : "开始导入"}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className={styles.importBlock}>
              <h3 className={styles.subHeading}>按来源导入</h3>
              <div className={styles.sourceGrid}>
                <button
                  type="button"
                  data-control-kind="card"
                  className={styles.sourceCard}
                  disabled={importBusy || !importTarget}
                  onClick={pickFolder}
                >
                  <span className={styles.sourceIcon}>
                    <ObsidianSourceIcon />
                  </span>
                  <span className={styles.sourceTitle}>Obsidian Vault</span>
                  <span className={styles.sourceDesc}>
                    选择本地 Vault 文件夹，自动保留目录树并解析双向链接
                  </span>
                </button>

                <button
                  type="button"
                  data-control-kind="card"
                  className={styles.sourceCard}
                  disabled={importBusy || !importTarget}
                  onClick={() => fileRef.current?.click()}
                >
                  <span className={styles.sourceIcon}>
                    <NotionZipSourceIcon />
                  </span>
                  <span className={styles.sourceTitle}>Notion 导出包 (.zip)</span>
                  <span className={styles.sourceDesc}>
                    解析嵌套压缩包、转换数据库 CSV 并上传本地图片附件
                  </span>
                </button>

                <button
                  type="button"
                  data-control-kind="card"
                  className={styles.sourceCard}
                  disabled={importBusy || !importTarget}
                  onClick={pickFolder}
                >
                  <span className={styles.sourceIcon}>
                    <MarkdownFolderIcon />
                  </span>
                  <span className={styles.sourceTitle}>Markdown 文件夹</span>
                  <span className={styles.sourceDesc}>
                    按本地文件夹层级批量导入 .md 笔记
                  </span>
                </button>
              </div>
            </div>

            {folderResult && (
              <div className={styles.resultBox} role="status">
                <p className={styles.resultTitle}>{folderResult.summary}</p>
                {folderResult.warnings.length > 0 && <ul className={styles.warnList}>
                  {folderResult.warnings.slice(0, 20).map((warning, index) => <li key={index}>{warning}</li>)}
                  {folderResult.warnings.length > 20 && <li>另有 {folderResult.warnings.length - 20} 条提示。</li>}
                </ul>}
              </div>
            )}
            {importResult && (
              <div className={styles.resultBox} role="status">
                <p className={styles.resultTitle}>✓ Notion 导出包导入完成</p>
                <div className={styles.statGrid}>
                  <div className={styles.statItem}>
                    <span className={styles.statVal}>{importResult.stats.docs}</span>
                    <span className={styles.statLabel}>导入文档</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statVal}>{importResult.stats.collections}</span>
                    <span className={styles.statLabel}>转换数据库</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statVal}>{importResult.stats.records}</span>
                    <span className={styles.statLabel}>数据库记录</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statVal}>{importResult.stats.attachments}</span>
                    <span className={styles.statLabel}>上传附件</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statVal}>{importResult.stats.linkedRefs}</span>
                    <span className={styles.statLabel}>重建双链</span>
                  </div>
                  <div className={styles.statItem}>
                    <span className={styles.statVal}>{importResult.stats.skipped}</span>
                    <span className={styles.statLabel}>跳过条目</span>
                  </div>
                </div>
                {importResult.warnings.length > 0 && (
                  <ul className={styles.warnList}>
                    {importResult.warnings.map((w, idx) => (
                      <li key={idx}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {/* ── 备份与升级 ── */}
        {tab === "ops" && (
          <div className={styles.sectionStack}>
            {opsLoading && <p className={styles.mutedNote}>正在读取实例健康状态…</p>}

            {opsStatus && (
              <>
                <section className={styles.sectionStack} aria-labelledby="instance-health">
                  <h3 id="instance-health" className={styles.subHeading}>实例健康概览</h3>
                  <div className={styles.kvList}>
                    <div className={styles.statusRow}>
                      <span>兼容状态</span>
                      <Badge tone={opsStatus.migrations.compatibleWithApp ? "success" : "warning"}>
                        {opsStatus.migrations.compatibleWithApp ? "数据库与应用兼容" : "数据库与应用不兼容"}
                      </Badge>
                    </div>
                    <div className={styles.statusRow}>
                      <span>运行环境</span>
                      <span>PostgreSQL {opsStatus.pgVersion.split(" ")[0]} · Node {opsStatus.nodeVersion}</span>
                    </div>
                    <div className={styles.statusRow}>
                      <span>最新备份</span>
                      <span>
                        {opsStatus.backups.latest
                          ? `${opsStatus.backups.latest.name}（${Math.max(1, Math.round(opsStatus.backups.latest.sizeBytes / 1024))} KB）`
                          : "尚未创建本地备份"}
                      </span>
                    </div>
                    <div className={styles.statusRow}>
                      <div className={styles.kvInfo}>
                        <span className={styles.kvLabel}>审计完整性</span>
                        <span className={styles.kvHint} role="status">
                          {!auditCheck ? "尚未校验" : auditCheck.ok
                            ? `审计链完整，已校验 ${auditCheck.checked} 条变更`
                            : `审计链异常（序号 ${auditCheck.brokenAt ?? "未知"}）`}
                        </span>
                      </div>
                      <Button type="button" size="sm" variant="ghost" loading={verifyingAudit} onClick={() => void handleVerifyAudit()}>
                        {verifyingAudit ? "正在校验…" : "校验哈希链"}
                      </Button>
                    </div>
                  </div>
                  <div className={styles.statGrid}>
                    <div className={styles.statItem}>
                      <span className={styles.statVal}>{opsStatus.workspaceCounts.docs}</span>
                      <span className={styles.statLabel}>活跃文档</span>
                    </div>
                    <div className={styles.statItem}>
                      <span className={styles.statVal}>{opsStatus.workspaceCounts.changes}</span>
                      <span className={styles.statLabel}>审计记录</span>
                    </div>
                    <div className={styles.statItem}>
                      <span className={styles.statVal}>
                        {opsStatus.workspaceCounts.files}（
                        {Math.ceil(opsStatus.workspaceCounts.filesBytes / 1024)} KB）
                      </span>
                      <span className={styles.statLabel}>附件存储</span>
                    </div>
                  </div>
                </section>

                <details className={styles.disclosure}>
                  <summary className={styles.disclosureSummary}>
                    命令行运维与迁移详情
                    <span className={styles.disclosureCaret} aria-hidden="true">▾</span>
                  </summary>
                  <div className={styles.opsDetails}>
                    <div className={styles.kvList}>
                      <div className={styles.statusRow}>
                        <span>数据库 Schema</span>
                        <span>{opsStatus.migrations.currentVersion ?? "未初始化"} · 已应用 {opsStatus.migrations.appliedCount}/{opsStatus.migrations.totalMigrations} 项</span>
                      </div>
                      <div className={styles.statusRow}>
                        <span>最新 Schema</span>
                        <span>{opsStatus.migrations.latestVersion ?? "无"}</span>
                      </div>
                      <div className={styles.statusRow}>
                        <span>迁移兼容性静态检查</span>
                        <Badge tone={opsStatus.backwardCompatLint.ok ? "success" : "warning"}>
                          {opsStatus.backwardCompatLint.ok
                            ? "符合 Expand-and-Contract"
                            : `发现 ${opsStatus.backwardCompatLint.issueCount} 项告警`}
                        </Badge>
                      </div>
                    </div>
                    <div className={styles.cmdList}>
                      {[
                        { key: "backup", label: "全量备份（数据库 + 附件 + SHA-256 清单，保留 14 份）", cmd: opsStatus.commands.backup },
                        { key: "verify", label: "备份归档离线校验演练（不改动数据）", cmd: opsStatus.commands.verifyBackup },
                        { key: "restore", label: "恢复备份并自动执行向后兼容增量迁移", cmd: opsStatus.commands.restore },
                        { key: "upgrade", label: "宿主机一键安全升级（自动备份 → 迁移 → 构建 → 审计校验）", cmd: opsStatus.commands.upgrade },
                        { key: "docker", label: "2C4G VPS Docker 生产栈一键拉取升级", cmd: opsStatus.commands.upgradeDocker },
                      ].map((item) => (
                        <div key={item.key} className={styles.cmdItem}>
                          <span className={styles.fieldLabel}>{item.label}</span>
                          <div className={styles.cmdRow}>
                            <code className={styles.cmdCode} data-scroll-x="true">{item.cmd}</code>
                            <button
                              type="button"
                              className={styles.ghostBtn}
                              onClick={() => void copyCommand(item.key, item.cmd)}
                            >
                              {copiedCmd === item.key ? "已复制" : "复制"}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </details>
              </>
            )}
          </div>
        )}

        {/* ── 审计导出（2 列紧凑表单） ── */}
        {tab === "audit" && (
          <div
            className={styles.auditSection}
            onKeyDown={(event) => {
              if (event.key === "Escape" && event.defaultPrevented) event.stopPropagation();
              if (event.key !== "Tab" || !dateField) return;
              const picker = (event.target as Element).closest('[data-testid="date-picker-popover"]');
              if (!picker) return;
              event.stopPropagation();
              const controls = picker.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)");
              const first = controls[0];
              const last = controls[controls.length - 1];
              if (event.shiftKey ? event.target === first : event.target === last) {
                event.preventDefault();
                (event.shiftKey ? last : first)?.focus();
              }
            }}
          >
            <div className={styles.auditGrid}>
              <div className={styles.field}>
                <Select
                  label="导出格式"
                  className={styles.select}
                  value={auditFormat}
                  options={[
                    { value: "jsonl", label: "JSONL（含完整 payload）" },
                    { value: "csv", label: "CSV（表格可读）" },
                  ]}
                  onChange={(value) => setAuditFormat(value as typeof auditFormat)}
                />
              </div>

              <div className={styles.field}>
                <Select
                  label="最低风险等级（可选）"
                  className={styles.select}
                  value={auditMinRisk || "all"}
                  options={[
                    { value: "all", label: "全部 (0–3)" },
                    ...RISK_CLASS_META.map(({ label }, risk) => ({ value: String(risk), label })),
                  ]}
                  onChange={(value) => setAuditMinRisk(value === "all" ? "" : String(value))}
                />
              </div>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="audit-from-input">
                  起始时间（可选）
                </label>
                <button
                  aria-expanded={dateField?.edge === "from"}
                  id="audit-from-input"
                  type="button"
                  className={`${styles.select} ${styles.dateBtn} ${!auditFrom ? styles.datePlaceholder : ""}`}
                  aria-haspopup="dialog"
                  onClick={(event) => setDateField({ edge: "from", anchor: event.currentTarget })}
                >
                  <span className={styles.dateValueText}>
                    {auditFrom ? auditFrom.replace("T", " ") : "选择日期与时间"}
                  </span>
                  <CalendarMiniIcon />
                </button>
              </div>

              <div className={styles.field}>
                <label className={styles.fieldLabel} htmlFor="audit-to-input">
                  截止时间（可选）
                </label>
                <button
                  aria-expanded={dateField?.edge === "to"}
                  id="audit-to-input"
                  type="button"
                  className={`${styles.select} ${styles.dateBtn} ${!auditTo ? styles.datePlaceholder : ""}`}
                  aria-haspopup="dialog"
                  onClick={(event) => setDateField({ edge: "to", anchor: event.currentTarget })}
                >
                  <span className={styles.dateValueText}>
                    {auditTo ? auditTo.replace("T", " ") : "选择日期与时间"}
                  </span>
                  <CalendarMiniIcon />
                </button>
              </div>

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <label className={styles.fieldLabel} htmlFor="audit-op-input">
                  操作名过滤（可选，精确匹配，如 node.create）
                </label>
                <input
                  id="audit-op-input"
                  type="text"
                  className={styles.textInput}
                  placeholder="留空表示全部操作"
                  value={auditOpFilter}
                  onChange={(e) => setAuditOpFilter(e.target.value)}
                />
              </div>
            </div>

            {dateField && (
              <DatePickerPopover
                anchor={dateField.anchor.getBoundingClientRect()}
                label={dateField.edge === "from" ? "起始时间" : "截止时间"}
                value={dateField.edge === "from" ? auditFrom : auditTo}
                onSave={(value) => {
                  const start = typeof value === "string" ? value : value?.start ?? "";
                  const local = start.length === 10 ? `${start}T00:00` : start;
                  (dateField.edge === "from" ? setAuditFrom : setAuditTo)(local);
                  if (typeof value === "object" && value?.end) {
                    setAuditFrom(local);
                    setAuditTo(value.end.length === 10 ? `${value.end}T23:59` : value.end);
                  }
                }}
                onClose={() => {
                  dateField.anchor.focus();
                  setDateField(null);
                }}
              />
            )}

            <div className={styles.auditFooter}>
              <div className={styles.btnRow}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={auditExporting}
                  onClick={() => void handleExportAudit()}
                >
                  {auditExporting ? "正在导出审计记录…" : `下载审计导出文件（.${auditFormat}）`}
                </button>
                {hasAuditFilters && (
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    onClick={() => {
                      setAuditFrom("");
                      setAuditTo("");
                      setAuditOpFilter("");
                      setAuditMinRisk("");
                    }}
                  >
                    重置筛选
                  </button>
                )}
              </div>
              <p className={styles.auditFootnote}>
                每条记录包含 seq、hash、prev_hash 与 payload，可离线独立校验审计链完整性。
              </p>
            </div>

            {auditDone && (
              <div className={styles.resultBox} role="status">
                <p className={styles.resultTitle}>✓ {auditDone}</p>
              </div>
            )}
          </div>
        )}
      </div>
    </SettingsPanelShell>
  );
}
