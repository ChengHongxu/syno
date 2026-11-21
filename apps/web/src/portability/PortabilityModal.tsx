import { SettingsPanelShell } from "../settings/SettingsPanelShell.tsx";
import { useEffect, useRef, useState } from "react";
import { Select } from "@syno/ui";
import { DatePickerPopover } from "../editor/collection/DatePickerPopover.tsx";
import { authHeaders } from "../lib/api.ts";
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
  spaceId: string;
  spaceName: string;
  initialTab?: "export" | "notion" | "ops" | "audit";
  onClose: () => void;
  onImported: (rootNodeId: string | null) => void;
  embedded?: boolean;
  hideTabs?: boolean;
}

export function PortabilityModal({
  token,
  spaceId,
  spaceName,
  initialTab = "export",
  onClose,
  onImported,
  embedded = false,
  hideTabs = false,
}: PortabilityModalProps) {
  const [tab, setTab] = useState<"export" | "notion" | "ops" | "audit">(initialTab);

  useEffect(() => {
    setTab(initialTab);
    setError(null);
  }, [initialTab]);

  // 导出状态
  const [exportScope, setExportScope] = useState<"workspace" | "space">("workspace");
  const [blockIds, setBlockIds] = useState<"referenced" | "all" | "none">("referenced");
  const [exporting, setExporting] = useState(false);
  const [exportDone, setExportDone] = useState<string | null>(null);

  // Notion 导入状态
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [createRoot, setCreateRoot] = useState(true);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<NotionImportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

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
    picker?.querySelector<HTMLInputElement>('input')?.focus({ preventScroll: true });
  }, [dateField]);
  const [auditFormat, setAuditFormat] = useState<"jsonl" | "csv">("jsonl");
  const [auditFrom, setAuditFrom] = useState("");
  const [auditTo, setAuditTo] = useState("");
  const [auditOpFilter, setAuditOpFilter] = useState("");
  const [auditMinRisk, setAuditMinRisk] = useState<"" | "0" | "1" | "2" | "3" | "4">("");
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

  function copyCommand(key: string, cmd: string) {
    void navigator.clipboard?.writeText(cmd).catch(() => {});
    setCopiedCmd(key);
    window.setTimeout(() => setCopiedCmd((cur) => (cur === key ? null : cur)), 1600);
  }

  async function handleExportAudit() {
    setAuditExporting(true);
    setError(null);
    setAuditDone(null);
    try {
      const params = new URLSearchParams({ format: auditFormat });
      if (auditFrom) params.set("from", new Date(auditFrom).toISOString());
      if (auditTo)   params.set("to", new Date(auditTo).toISOString());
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
      if (exportScope === "space") params.set("spaceId", spaceId);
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
    if (!selectedFile) {
      setError("请先选择 Notion 导出的 .zip 压缩包");
      return;
    }
    setImporting(true);
    setError(null);
    setImportResult(null);
    try {
      const params = new URLSearchParams({
        spaceId,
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
      onImported(data.rootNodeId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Notion 导入失败");
    } finally {
      setImporting(false);
    }
  }

  const tabMeta: Record<"export" | "notion" | "ops" | "audit", { title: string; subtitle: string }> = {
    export: { title: "全库导出", subtitle: "开放格式带走全部知识资产（Markdown + CSV + JSON + 附件）" },
    notion: { title: "导入 Notion 压缩包", subtitle: "一键迁入 Notion 导出包，自动保留页面层级、数据库与附件" },
    ops: { title: "备份与升级", subtitle: "查看 Schema 迁移状态、备份快照与审计链完整性" },
    audit: { title: "审计导出", subtitle: "导出全部变更审计记录（JSONL / CSV），支持按时间与风险过滤" },
  };

  return (
    <SettingsPanelShell embedded={embedded} onClose={onClose} drawer label={embedded ? tabMeta[tab].title : "数据导出与迁移"}
      className={embedded ? `${styles.drawer} ${styles.drawerEmbedded}` : styles.drawer}>
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <h2 className={styles.title}>{embedded && hideTabs ? tabMeta[tab].title : "数据导出与迁移"}</h2>
          <p className={styles.subtitle}>
            {embedded && hideTabs
              ? tabMeta[tab].subtitle
              : "开放格式带走全部知识资产，或一键迁入 Notion 导出包"}
          </p>
        </div>
        {!embedded && (
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭导出与迁移面板"
          >
            ✕
          </button>
        )}
      </div>

      {!hideTabs && (
        <div className={styles.tabs} role="tablist">
          <button
            type="button"
            role="tab"
            className={styles.tab}
            data-active={String(tab === "export")}
            aria-selected={tab === "export"}
            onClick={() => {
              setTab("export");
              setError(null);
            }}
          >
            全库导出（ZIP）
          </button>
          <button
            type="button"
            role="tab"
            className={styles.tab}
            data-active={String(tab === "notion")}
            aria-selected={tab === "notion"}
            onClick={() => {
              setTab("notion");
              setError(null);
            }}
          >
            导入 Notion 压缩包
          </button>
          <button
            type="button"
            role="tab"
            className={styles.tab}
            data-active={String(tab === "ops")}
            aria-selected={tab === "ops"}
            onClick={() => {
              setTab("ops");
              setError(null);
            }}
          >
            备份与升级
          </button>
          <button
            type="button"
            role="tab"
            className={styles.tab}
            data-active={String(tab === "audit")}
            aria-selected={tab === "audit"}
            onClick={() => {
              setTab("audit");
              setError(null);
            }}
          >
            审计导出
          </button>
        </div>
      )}

        <div className={styles.body}>
          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}

          {tab === "export" && (
            <>
              <div className={styles.banner}>
                导出包同时包含人类可读的 Markdown / CSV 文件、无损 JSON 结构数据（块树、集合 Schema、双链关系图）以及所有原始附件，严格遵循当前账号的读写与块级脱敏权限。
              </div>

              <div className={styles.card}>
                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="export-scope-select">
                    导出范围
                  </label>
                  <select
                    id="export-scope-select"
                    className={styles.select}
                    value={exportScope}
                    onChange={(e) => setExportScope(e.target.value as "workspace" | "space")}
                  >
                    <option value="workspace">整个工作空间（全部可访问空间 + 附件）</option>
                    <option value="space">仅当前空间（{spaceName}）</option>
                  </select>
                </div>

                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="export-blockids-select">
                    Markdown 块 ID 注释档位
                  </label>
                  <select
                    id="export-blockids-select"
                    className={styles.select}
                    value={blockIds}
                    onChange={(e) =>
                      setBlockIds(e.target.value as "referenced" | "all" | "none")
                    }
                  >
                    <option value="referenced">仅被引用的块保留注释（推荐）</option>
                    <option value="all">每块均附带块 ID 注释（便于外部脚本定位）</option>
                    <option value="none">纯净标准 Markdown（不含注释）</option>
                  </select>
                </div>

                <pre className={styles.treeList}>{`syno-export-<workspace>.zip
├── manifest.json          # 导出清单与数量统计
├── markdown/<空间>/       # 层级目录 .md 文档与集合 .csv / .schema.json
├── json/                  # 无损 nodes.json / spaces.json / edges.json / files.json
└── attachments/           # 原始图片与附件字节（Markdown 已改写为相对路径）`}</pre>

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
            </>
          )}

          {tab === "notion" && (
            <>
              <div className={styles.banner}>
                在 Notion 中选择「Export → Markdown &amp; CSV → Include subpages」下载 .zip 后直接拖入此处。同知会自动展开嵌套 Part zip、清理 32 位哈希后缀、将数据库 CSV 转为结构化集合（并把行子页回填为记录正文）、上传本地图片附件并重建页面双链。
              </div>

              <div className={styles.card}>
                <input
                  ref={fileRef}
                  type="file"
                  accept=".zip,application/zip"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0] ?? null;
                    setSelectedFile(f);
                    setError(null);
                  }}
                />
                <div
                  className={styles.dropzone}
                  role="button"
                  tabIndex={0}
                  onClick={() => fileRef.current?.click()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      fileRef.current?.click();
                    }
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const f = e.dataTransfer.files?.[0] ?? null;
                    if (f) {
                      setSelectedFile(f);
                      setError(null);
                    }
                  }}
                >
                  <p className={styles.dropTitle}>
                    {selectedFile
                      ? `已选择：${selectedFile.name}（${Math.max(1, Math.round(selectedFile.size / 1024))} KB）`
                      : "点击选择或拖拽 Notion 导出的 .zip 文件"}
                  </p>
                  <p className={styles.dropHint}>
                    目标空间：{spaceName} · 单包上限 32MB · 所有变更写入审计链
                  </p>
                </div>

                <label className={styles.checkLabel}>
                  <input
                    type="checkbox"
                    checked={createRoot}
                    onChange={(e) => setCreateRoot(e.target.checked)}
                  />
                  <span>自动创建「Notion 导入」根目录归纳导入内容（推荐）</span>
                </label>

                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={importing || !selectedFile}
                  onClick={() => void handleImportNotion()}
                >
                  {importing ? "正在解析并导入…" : "开始导入到当前空间"}
                </button>
              </div>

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
                      <span className={styles.statLabel}>转换集合</span>
                    </div>
                    <div className={styles.statItem}>
                      <span className={styles.statVal}>{importResult.stats.records}</span>
                      <span className={styles.statLabel}>集合记录</span>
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
            </>
          )}

          {tab === "ops" && (
            <>
              <div className={styles.banner}>
                同知遵循「Expand-and-Contract 只增不破」向后兼容迁移策略：支持旧版本备份恢复到新版本应用自动平滑升级，2C4G VPS 上可通过单条命令完成备份、迁移与重启。
              </div>

              {opsLoading && <div className={styles.banner}>正在读取实例运行与迁移状态…</div>}

              {opsStatus && (
                <>
                  <div className={styles.card}>
                    <div className={styles.statusRow}>
                      <span>当前数据库 Schema</span>
                      <span
                        className={
                          opsStatus.migrations.compatibleWithApp ? styles.badgeOk : styles.badgeWarn
                        }
                      >
                        {opsStatus.migrations.currentVersion ?? "未初始化"}（
                        {opsStatus.migrations.appliedCount}/{opsStatus.migrations.totalMigrations}）
                      </span>
                    </div>
                    <div className={styles.statusRow}>
                      <span>迁移向后兼容静态检查</span>
                      <span
                        className={
                          opsStatus.backwardCompatLint.ok ? styles.badgeOk : styles.badgeWarn
                        }
                      >
                        {opsStatus.backwardCompatLint.ok
                          ? "✓ 全部符合 Expand-and-Contract"
                          : `发现 ${opsStatus.backwardCompatLint.issueCount} 项告警`}
                      </span>
                    </div>
                    <div className={styles.statusRow}>
                      <span>运行环境</span>
                      <span>
                        PostgreSQL {opsStatus.pgVersion.split(" ")[0]} · Node {opsStatus.nodeVersion}
                      </span>
                    </div>
                    <div className={styles.statusRow}>
                      <span>本地备份快照</span>
                      <span>
                        {opsStatus.backups.count > 0 && opsStatus.backups.latest
                          ? `${opsStatus.backups.count} 份（最新 ${opsStatus.backups.latest.name}，${Math.max(1, Math.round(opsStatus.backups.latest.sizeBytes / 1024))} KB）`
                          : "尚未创建本地备份"}
                      </span>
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
                          {Math.max(1, Math.round(opsStatus.workspaceCounts.filesBytes / 1024))} KB）
                        </span>
                        <span className={styles.statLabel}>附件存储</span>
                      </div>
                    </div>
                    <div className={styles.btnRow}>
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={verifyingAudit}
                        onClick={() => void handleVerifyAudit()}
                      >
                        {verifyingAudit ? "正在校验 SHA-256 审计链…" : "立即校验审计哈希链"}
                      </button>
                      {auditCheck && (
                        <span className={auditCheck.ok ? styles.badgeOk : styles.badgeWarn}>
                          {auditCheck.ok
                            ? `✓ 审计链完整（已校验 ${auditCheck.checked} 条变更）`
                            : `✗ 审计链异常（seq=${auditCheck.brokenAt ?? "?"}）`}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className={styles.card}>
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
                            <code className={styles.cmdCode}>{item.cmd}</code>
                            <button
                              type="button"
                              className={styles.ghostBtn}
                              onClick={() => copyCommand(item.key, item.cmd)}
                            >
                              {copiedCmd === item.key ? "已复制" : "复制"}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          {tab === "audit" && (
            <>
              <div className={styles.banner}>
                导出当前工作空间全部变更记录（审计链）为 JSONL 或 CSV，可按时间段、操作名、最低风险等级过滤。每条记录包含 seq、hash、prev_hash 与 payload，可用外部脚本独立重放验证哈希链完整性。只有工作空间所有者可导出。
              </div>

              <div className={styles.card} onKeyDown={(event) => {
                if (event.key === "Escape" && event.defaultPrevented) event.stopPropagation();
                if (event.key !== "Tab" || !dateField) return;
                const picker = (event.target as Element).closest('[data-testid="date-picker-popover"]');
                if (!picker) return;
                event.stopPropagation();
                const controls = picker.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)');
                const first = controls[0];
                const last = controls[controls.length - 1];
                if (event.shiftKey ? event.target === first : event.target === last) {
                  event.preventDefault();
                  (event.shiftKey ? last : first)?.focus();
                }
              }}>
                <div className={styles.field}>
                  <Select label="导出格式" className={styles.select}
                    value={auditFormat} options={[
                      { value: "jsonl", label: "JSONL（每行一条 JSON，含完整 payload，推荐用于脚本校验）" },
                      { value: "csv", label: "CSV（表格可读，payload 序列化为 JSON 字符串）" }
                    ]} onChange={(value) => setAuditFormat(value as typeof auditFormat)} />
                </div>

                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="audit-from-input">
                    起始时间（可选）
                  </label>
                  <button aria-expanded={dateField?.edge === "from"} id="audit-from-input" type="button" className={styles.select} aria-haspopup="dialog"
                    onClick={(event) => setDateField({ edge: "from", anchor: event.currentTarget })}>
                    {auditFrom.replace("T", " ") || "选择日期与时间"}
                  </button>
                </div>

                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="audit-to-input">
                    截止时间（可选）
                  </label>
                  <button aria-expanded={dateField?.edge === "to"} id="audit-to-input" type="button" className={styles.select} aria-haspopup="dialog"
                    onClick={(event) => setDateField({ edge: "to", anchor: event.currentTarget })}>
                    {auditTo.replace("T", " ") || "选择日期与时间"}
                  </button>
                </div>

                <div className={styles.field}>
                  <label className={styles.fieldLabel} htmlFor="audit-op-input">
                    操作名过滤（可选，精确匹配，如 node.create）
                  </label>
                  <input
                    id="audit-op-input"
                    type="text"
                    className={styles.select}
                    placeholder="留空表示全部操作"
                    value={auditOpFilter}
                    onChange={(e) => setAuditOpFilter(e.target.value)}
                  />
                </div>

                <div className={styles.field}>
                  <Select label="最低风险等级（可选）" className={styles.select}
                    value={auditMinRisk || "all"} options={[
                      { value: "all", label: "全部（0–4）" },
                      { value: "0", label: "0 以上（含只读）" },
                      { value: "1", label: "1 以上（含低风险）" },
                      { value: "2", label: "2 以上（含中风险）" },
                      { value: "3", label: "3 以上（含高风险）" },
                      { value: "4", label: "4（仅不可逆）" }
                    ]} onChange={(value) => setAuditMinRisk((value === "all" ? "" : value) as typeof auditMinRisk)} />
                </div>

                {dateField && (
                  <DatePickerPopover anchor={dateField.anchor.getBoundingClientRect()}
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
                    onClose={() => { dateField.anchor.focus(); setDateField(null); }}
                  />
                )}
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={auditExporting}
                  onClick={() => void handleExportAudit()}
                >
                  {auditExporting ? "正在导出审计记录…" : `下载审计导出文件（.${auditFormat}）`}
                </button>
              </div>

              {auditDone && (
                <div className={styles.resultBox} role="status">
                  <p className={styles.resultTitle}>✓ {auditDone}</p>
                </div>
              )}
            </>
          )}
        </div>
      </SettingsPanelShell>
  );

}
