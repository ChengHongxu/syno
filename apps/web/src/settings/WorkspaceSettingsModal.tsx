import { lazy, Suspense, useEffect, useState } from "react";
import { XIcon } from "../components/icons.tsx";
import styles from "./WorkspaceSettingsModal.module.css";

const AgentPage = lazy(() => import("../agents/AgentPage.tsx"));
const PermissionsMatrix = lazy(() => import("../permissions/PermissionsMatrix.tsx"));
const WebhookPanel = lazy(() => import("../webhooks/WebhookPanel.tsx"));
const BillingPanel = lazy(() => import("../billing/BillingPanel.tsx"));
const OrgPanel = lazy(() => import("../orgs/OrgPanel.tsx"));
const PluginPanel = lazy(() => import("../plugins/PluginPanel.tsx"));
const PortabilityModal = lazy(() =>
  import("../portability/PortabilityModal.tsx").then((m) => ({ default: m.PortabilityModal })),
);

export type SettingsTab =
  | "agents"
  | "permissions"
  | "webhooks"
  | "billing"
  | "orgs"
  | "plugins"
  | "import"
  | "export"
  | "ops"
  | "audit";

export interface WorkspaceSettingsModalProps {
  token: string;
  spaceId: string | null;
  spaceName: string;
  initialTab?: SettingsTab;
  initialObject?: string | null;
  initialPrincipalId?: string | null;
  busyImport?: boolean;
  onClose: () => void;
  onPickVault: () => void;
  onNavigateNode: (nodeId: string) => void;
  onDataChanged: () => void;
  onImported: (rootNodeId: string | null) => void;
}

const GROUPS: Array<{
  label: string;
  items: Array<{ id: SettingsTab; label: string }>;
}> = [
  {
    label: "工作区与团队",
    items: [
      { id: "agents", label: "Agent 管理" },
      { id: "permissions", label: "权限与授权" },
      { id: "webhooks", label: "事件订阅" },
      { id: "billing", label: "计费与套餐" },
      { id: "orgs", label: "组织与 SSO" },
      { id: "plugins", label: "插件管理" },
    ],
  },
  {
    label: "数据导入与运维",
    items: [
      { id: "import", label: "导入 Vault / Notion" },
      { id: "export", label: "全库导出" },
      { id: "ops", label: "备份与升级" },
      { id: "audit", label: "审计导出" },
    ],
  },
];

export default function WorkspaceSettingsModal({
  token,
  spaceId,
  spaceName,
  initialTab = "agents",
  initialObject = null,
  initialPrincipalId = null,
  busyImport = false,
  onClose,
  onPickVault,
  onNavigateNode,
  onDataChanged,
  onImported,
}: WorkspaceSettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [permObject, setPermObject] = useState<string | null>(initialObject);
  const [permPrincipalId, setPermPrincipalId] = useState<string | null>(initialPrincipalId);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setPermObject(initialObject);
    setPermPrincipalId(initialPrincipalId);
  }, [initialObject, initialPrincipalId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div
      className={styles.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      data-testid="workspace-settings-backdrop"
    >
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="工作区设置"
        data-testid="workspace-settings-modal"
      >
        <nav className={styles.sidebar} aria-label="工作区设置导航">
          <div className={styles.sidebarHeader}>
            <h2 className={styles.sidebarTitle}>工作区设置</h2>
          </div>

          {GROUPS.map((group) => (
            <div key={group.label} className={styles.group} role="tablist" aria-label={group.label}>
              <p className={styles.groupLabel}>{group.label}</p>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === item.id}
                  className={styles.tabBtn}
                  data-testid={`settings-tab-${item.id}`}
                  onClick={() => setTab(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className={styles.content}>
          <div className={styles.contentTopBar}>
            <span className={styles.contentCrumb}>
              {GROUPS.find((g) => g.items.some((i) => i.id === tab))?.label}
              <span className={styles.contentCrumbSep} aria-hidden>/</span>
              <span className={styles.contentCrumbCurrent}>
                {GROUPS.flatMap((g) => g.items).find((i) => i.id === tab)?.label}
              </span>
            </span>
            <button
              type="button"
              className={styles.closeBtn}
              onClick={onClose}
              aria-label="关闭工作区设置"
              title="关闭 (Esc)"
            >
              <XIcon />
            </button>
          </div>

          <div className={styles.panelHost} data-testid={`settings-panel-${tab}`}>
            <Suspense fallback={<div className={styles.loading}>加载中…</div>}>
              {tab === "agents" && (
                <AgentPage
                  token={token}
                  embedded
                  onClose={onClose}
                  onOpenPermissions={(agentId) => {
                    setPermPrincipalId(agentId);
                    setTab("permissions");
                  }}
                />
              )}

              {tab === "permissions" && (
                <PermissionsMatrix
                  token={token}
                  embedded
                  initialObject={permObject}
                  initialPrincipalId={permPrincipalId}
                  onClose={onClose}
                  onNavigateNode={(nodeId) => {
                    onClose();
                    onNavigateNode(nodeId);
                  }}
                  onPermissionsChanged={onDataChanged}
                />
              )}

              {tab === "webhooks" && (
                <WebhookPanel token={token} embedded onClose={onClose} />
              )}

              {tab === "billing" && (
                <BillingPanel token={token} embedded onClose={onClose} />
              )}

              {tab === "orgs" && (
                <OrgPanel token={token} embedded onClose={onClose} />
              )}

              {tab === "plugins" && (
                <PluginPanel token={token} embedded onClose={onClose} />
              )}

              {tab === "import" && (
                <div className={styles.importScroll}>
                  <section className={styles.vaultSection} aria-label="导入 Obsidian Vault">
                    <div className={styles.vaultInfo}>
                      <h3 className={styles.vaultTitle}>导入 Obsidian Vault / Markdown 文件夹</h3>
                      <p className={styles.vaultDesc}>
                        选择一个本地文件夹，按目录树自动导入所有 Markdown 文档并解析双向链接。
                      </p>
                    </div>
                    <button
                      type="button"
                      className={styles.vaultBtn}
                      disabled={!spaceId || busyImport}
                      onClick={() => {
                        onClose();
                        onPickVault();
                      }}
                    >
                      选择文件夹导入
                    </button>
                  </section>

                  {spaceId ? (
                    <PortabilityModal
                      token={token}
                      spaceId={spaceId}
                      spaceName={spaceName}
                      initialTab="notion"
                      embedded
                      hideTabs
                      onClose={onClose}
                      onImported={(rootId) => {
                        onImported(rootId);
                      }}
                    />
                  ) : (
                    <div className={styles.noSpaceNotice}>暂无可用工作空间，请刷新后重试。</div>
                  )}
                </div>
              )}

              {(tab === "export" || tab === "ops" || tab === "audit") && (
                spaceId ? (
                  <PortabilityModal
                    token={token}
                    spaceId={spaceId}
                    spaceName={spaceName}
                    initialTab={tab}
                    embedded
                    hideTabs
                    onClose={onClose}
                    onImported={onImported}
                  />
                ) : (
                  <div className={styles.noSpaceNotice}>暂无可用工作空间，请刷新后重试。</div>
                )
              )}
            </Suspense>
          </div>
        </div>
      </div>
    </div>
  );
}
