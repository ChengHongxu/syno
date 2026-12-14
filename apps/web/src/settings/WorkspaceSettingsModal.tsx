import { ModalShell } from "@syno/ui";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { XIcon } from "../components/icons.tsx";
import type { ThemePref } from "../lib/theme.ts";
import styles from "./WorkspaceSettingsModal.module.css";

const PreferencesPanel = lazy(() => import("./PreferencesPanel.tsx"));
const WorkspaceGeneralPanel = lazy(() => import("./WorkspaceGeneralPanel.tsx"));
const MembersPanel = lazy(() => import("./MembersPanel.tsx"));
const AgentPage = lazy(() => import("../agents/AgentPage.tsx"));
const PermissionsMatrix = lazy(() => import("../permissions/PermissionsMatrix.tsx"));
const WebhookPanel = lazy(() => import("../webhooks/WebhookPanel.tsx"));
const PortabilityModal = lazy(() =>
  import("../portability/PortabilityModal.tsx").then((m) => ({ default: m.PortabilityModal })),
);
const AutomationsPanel = lazy(() => import("./AutomationsPanel.tsx"));
const TemplatesPromptsPanel = lazy(() => import("./TemplatesPromptsPanel.tsx"));
const McpAppsPanel = lazy(() => import("./McpAppsPanel.tsx"));

export type SettingsTab =
  | "preferences"
  | "general"
  | "members"
  | "agents"
  | "permissions"
  | "webhooks"
  | "automations"
  | "templates"
  | "mcpApps"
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
  themePref?: ThemePref;
  onChangeTheme?: (pref: ThemePref) => void;
  spaces?: Array<{ id: string; name: string }>;
  onRefreshSpaces?: () => void;
  onTagsChanged?: () => void;
  onClose: () => void;
  onPickVault: () => void;
  onNavigateNode: (nodeId: string) => void;
  onDataChanged: () => void;
  onImported: (rootNodeId: string | null) => void;
}

interface NavItem {
  id: SettingsTab;
  label: string;
  keywords: string;
}

const GROUPS: Array<{
  label: string;
  items: NavItem[];
}> = [
  {
    label: "个人账户",
    items: [
      {
        id: "preferences",
        label: "偏好设置",
        keywords: "外观 主题 浅色 深色 跟随系统 字体 语言 快捷键 theme font language shortcut",
      },
    ],
  },
  {
    label: "工作区",
    items: [
      {
        id: "general",
        label: "工作区通用",
        keywords: "空间 通用 基本信息 新建空间 概览 general workspace space",
      },
      {
        id: "members",
        label: "成员管理",
        keywords: "成员 人员 人类 团队 邀请 members people users",
      },
      {
        id: "permissions",
        label: "权限与授权",
        keywords: "权限 角色 授权 诊断 访问控制 块级 permissions roles acl grants",
      },
      {
        id: "agents",
        label: "Agent 管理",
        keywords: "agent 助手 信任 凭据 令牌 mcp oauth",
      },
      {
        id: "webhooks",
        label: "事件订阅",
        keywords: "webhook 事件 订阅 回调 推送通知",
      },
    ],
  },
  {
    label: "扩展与自动化",
    items: [
      {
        id: "automations",
        label: "自动化规则",
        keywords: "automation 自动化 规则 触发器 cron dsl 工作流",
      },
      {
        id: "templates",
        label: "模板与 Prompt",
        keywords: "template prompt skill 模板 变量 提示词 mcp",
      },
      {
        id: "mcpApps",
        label: "MCP Apps",
        keywords: "mcp apps widget iframe sandbox sep-1865 扩展 插件 沙箱 组件",
      },
    ],
  },
  {
    label: "数据与运维",
    items: [
      {
        id: "import",
        label: "导入",
        keywords: "导入 vault obsidian notion markdown zip import",
      },
      {
        id: "export",
        label: "全库导出",
        keywords: "全库导出 导出 打包 zip markdown csv json export",
      },
      {
        id: "ops",
        label: "备份与升级",
        keywords: "备份 恢复 升级 迁移 哈希校验 backup restore upgrade",
      },
      {
        id: "audit",
        label: "审计导出",
        keywords: "审计 日志 变更 哈希链 jsonl csv audit",
      },
    ],
  },
];

function NavIcon({ id }: { id: SettingsTab }) {
  const props = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    className: styles.tabIcon,
    "aria-hidden": true as const,
    focusable: false,
  };

  switch (id) {
    case "preferences":
      return (
        <svg {...props}>
          <line x1="4" y1="7" x2="20" y2="7" />
          <circle cx="9" cy="7" r="2" />
          <line x1="4" y1="17" x2="20" y2="17" />
          <circle cx="15" cy="17" r="2" />
        </svg>
      );
    case "general":
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      );
    case "members":
      return (
        <svg {...props}>
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    case "permissions":
      return (
        <svg {...props}>
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case "agents":
      return (
        <svg {...props}>
          <rect x="4" y="8" width="16" height="11" rx="2" />
          <path d="M12 4v4" />
          <circle cx="12" cy="3" r="1" />
          <path d="M9 13h.01M15 13h.01" />
          <path d="M9 16h6" />
        </svg>
      );
    case "webhooks":
      return (
        <svg {...props}>
          <path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9" />
          <path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.4" />
          <circle cx="12" cy="12" r="2" />
          <path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.4" />
          <path d="M19.1 4.9C23 8.8 23 15.2 19.1 19.1" />
        </svg>
      );
    case "automations":
      return (
        <svg {...props}>
          <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z" />
        </svg>
      );
    case "templates":
      return (
        <svg {...props}>
          <rect x="4" y="3" width="16" height="18" rx="2" />
          <path d="M8 8h8M8 12h8M8 16h5" />
        </svg>
      );
    case "mcpApps":
      return (
        <svg {...props}>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <path d="M3 9h18" />
          <path d="m10 14 2 2 4-4" />
        </svg>
      );
    case "import":
      return (
        <svg {...props}>
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M5 20h14" />
        </svg>
      );
    case "export":
      return (
        <svg {...props}>
          <path d="M12 15V3" />
          <path d="m7 8 5-5 5 5" />
          <path d="M5 20h14" />
        </svg>
      );
    case "ops":
      return (
        <svg {...props}>
          <ellipse cx="12" cy="5" rx="8" ry="3" />
          <path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5" />
          <path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3" />
        </svg>
      );
    case "audit":
      return (
        <svg {...props}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <path d="m9 15 2 2 4-4" />
        </svg>
      );
  }
}

export default function WorkspaceSettingsModal({
  token,
  spaceId,
  spaceName,
  initialTab = "general",
  initialObject = null,
  initialPrincipalId = null,
  busyImport = false,
  themePref,
  onChangeTheme,
  spaces,
  onRefreshSpaces,
  onTagsChanged,
  onClose,
  onPickVault,
  onNavigateNode,
  onDataChanged,
  onImported,
}: WorkspaceSettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [permObject, setPermObject] = useState<string | null>(initialObject);
  const [permPrincipalId, setPermPrincipalId] = useState<string | null>(initialPrincipalId);
  const [searchQuery, setSearchQuery] = useState("");
  const modalRef = useRef<HTMLDivElement>(null);

  // 打开时将初始焦点落到模态容器本身，避免 ModalShell 首帧抢焦导致首项残留蓝色 focus ring；
  // 焦点仍位于弹层内，Tab 仍从第一项开始并完整保留键盘 :focus-visible 焦点环。
  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        modalRef.current?.focus({ preventScroll: true });
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, []);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setPermObject(initialObject);
    setPermPrincipalId(initialPrincipalId);
  }, [initialObject, initialPrincipalId]);

  const filteredGroups = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return GROUPS;
    return GROUPS.map((group) => ({
      ...group,
      items: group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.keywords.toLowerCase().includes(q) ||
          group.label.toLowerCase().includes(q),
      ),
    })).filter((group) => group.items.length > 0);
  }, [searchQuery]);

  const activeGroup = GROUPS.find((g) => g.items.some((i) => i.id === tab));
  const activeItem = activeGroup?.items.find((i) => i.id === tab);

  return (
    <ModalShell open onClose={onClose} showCloseButton={false} className={styles.frame} aria-label="工作区设置">
      <div ref={modalRef} tabIndex={-1} className={styles.modal} data-testid="workspace-settings-modal">
        <nav className={styles.sidebar} aria-label="工作区设置导航">
          <div className={styles.sidebarHeader}>
            <h2 className={styles.sidebarTitle}>工作区设置</h2>
          </div>

          <div className={styles.searchBox}>
            <svg
              className={styles.searchIcon}
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              type="search"
              className={styles.searchInput}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && searchQuery) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery("");
                }
              }}
              placeholder="搜索设置…"
              aria-label="搜索设置"
              data-focus-ring="none"
            />
            {searchQuery && (
              <button
                type="button"
                className={styles.searchClearBtn}
                onClick={() => setSearchQuery("")}
                aria-label="清除搜索"
              >
                <XIcon size={16} />
              </button>
            )}
          </div>

          <div className={styles.navScroll}>
            {filteredGroups.length === 0 ? (
              <p className={styles.navEmpty}>未找到匹配的设置项</p>
            ) : (
              filteredGroups.map((group) => (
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
                      <NavIcon id={item.id} />
                      <span className={styles.tabLabel}>{item.label}</span>
                    </button>
                  ))}
                </div>
              ))
            )}
          </div>
        </nav>

        <div className={styles.content}>
          <div className={styles.contentTopBar}>
            <span className={styles.contentCrumb}>
              {activeGroup?.label}
              <span className={styles.contentCrumbSep} aria-hidden>/</span>
              <span className={styles.contentCrumbCurrent}>{activeItem?.label}</span>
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

          <div className={styles.panelHost} data-testid={`settings-panel-${tab}`} tabIndex={-1}>
            <Suspense fallback={<div className={styles.loading}>加载中…</div>}>
              {tab === "preferences" && (
                <PreferencesPanel
                  token={token}
                  themePref={themePref}
                  onChangeTheme={onChangeTheme}
                />
              )}

              {tab === "general" && (
                <WorkspaceGeneralPanel
                  token={token}
                  spaceId={spaceId}
                  spaceName={spaceName}
                  spaces={spaces}
                  onRefreshSpaces={onRefreshSpaces}
                  onTagsChanged={onTagsChanged}
                  onOpenTab={(nextTab) => setTab(nextTab)}
                />
              )}

              {tab === "members" && (
                <MembersPanel
                  token={token}
                  onOpenPermissions={(principalId) => {
                    setPermPrincipalId(principalId);
                    setTab("permissions");
                  }}
                />
              )}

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

              {tab === "automations" && (
                <AutomationsPanel token={token} spaceId={spaceId} spaceName={spaceName} />
              )}

              {tab === "templates" && (
                <TemplatesPromptsPanel
                  token={token}
                  spaceId={spaceId}
                  spaceName={spaceName}
                  onDataChanged={onDataChanged}
                  onNavigateNode={onNavigateNode}
                  onClose={onClose}
                />
              )}

              {tab === "mcpApps" && <McpAppsPanel token={token} />}

              {tab === "import" && (
                spaceId ? (
                  <PortabilityModal
                    token={token}
                    spaceId={spaceId}
                    spaceName={spaceName}
                    initialTab="notion"
                    embedded
                    hideTabs
                    busyImport={busyImport}
                    onPickVault={() => {
                      onClose();
                      onPickVault();
                    }}
                    onClose={onClose}
                    onImported={(rootId) => {
                      onImported(rootId);
                    }}
                  />
                ) : (
                  <div className={styles.noSpaceNotice}>暂无可用工作空间，请刷新后重试。</div>
                )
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
    </ModalShell>
  );
}
