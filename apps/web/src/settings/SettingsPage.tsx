import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { IconButton } from "@syno/ui";
import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from "react";
import { XIcon } from "../components/icons.tsx";
import { WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import type { ThemePref } from "../lib/theme.ts";
import { AppLink } from "../router/AppLink.tsx";
import { navigate } from "../router/router.ts";
import type { NavNode } from "../layout/shell/types.ts";
import type { AppearanceSettings } from "./PreferencesPanel.tsx";
import { filterSettingsGroups, normalizeSettingsTab, SETTINGS_GROUPS, settingsSection, singleMatchingSettingsTab, type SettingsTab } from "./settings-navigation.ts";
import appearanceStyles from "./PreferencesPanel.module.css";
import styles from "./WorkspaceSettingsModal.module.css";

export type { SettingsTab } from "./settings-navigation.ts";

const AccountPanel = lazy(() => import("./AccountPanel.tsx"));
const PreferencesPanel = lazy(() => import("./PreferencesPanel.tsx"));
const ShortcutsPanel = lazy(() => import("./ShortcutsPanel.tsx"));
const WorkspaceGeneralPanel = lazy(() => import("./WorkspaceGeneralPanel.tsx"));
const SpacesPanel = lazy(() => import("./SpacesPanel.tsx"));
const SpaceSettingsPage = lazy(() => import("./SpaceSettingsPage.tsx"));
const MembersPanel = lazy(() => import("./MembersPanel.tsx"));
const TagsPanel = lazy(() => import("./TagsPanel.tsx"));
const PermissionsMatrix = lazy(() => import("../permissions/PermissionsMatrix.tsx"));
const WebhookPanel = lazy(() => import("../webhooks/WebhookPanel.tsx"));
const PortabilityModal = lazy(() => import("../portability/PortabilityModal.tsx").then((module) => ({ default: module.PortabilityModal })));
const AutomationsPanel = lazy(() => import("./AutomationsPanel.tsx"));
const TemplatesPromptsPanel = lazy(() => import("./TemplatesPromptsPanel.tsx"));
const McpAppsPanel = lazy(() => import("./McpAppsPanel.tsx"));

export interface SettingsPageProps {
  token: string;
  spaceId?: string | null;
  spaceName?: string;
  initialTab?: string;
  initialObject?: string | null;
  initialPrincipalId?: string | null;
  busyImport?: boolean;
  themePref?: ThemePref;
  onChangeTheme?: (pref: ThemePref) => void;
  appearance?: AppearanceSettings | null;
  onUpdateAppearance?: (patch: Partial<AppearanceSettings>) => Promise<void>;
  spaces?: Array<{ id: string; name: string }>;
  journalNodes?: NavNode[];
  spaceSettingsId?: string | null;
  onSpaceSettingsDeleted?: (spaceId: string) => void;
  onRefreshSpaces?: () => void;
  onTagsChanged?: () => void;
  onClose?: () => void;
  onPickVault?: (targetSpaceId: string) => void;
  onNavigateNode?: (nodeId: string) => void;
  onDataChanged?: () => void;
  onImported?: (rootNodeId: string | null, targetSpaceId: string) => void;
  onSelectTab?: (tab: SettingsTab, principalId?: string | null) => void;
  onOpenSpaceSettingsLink?: (event: MouseEvent<HTMLAnchorElement>) => void;
}

const noop = () => {};

const NAV_PATHS: Record<ReturnType<typeof settingsSection>, string> = {
  agents: "",
  account: "M4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  preferences: "M4 7h16M4 17h16M9 4v6m6 4v6",
  shortcuts: "M3 6h18v12H3zM7 10h.01m5 0h.01m5 0h.01M8 14h8",
  general: "M4 3h16v18H4zM8 8h8m-8 4h8m-8 4h5",
  spaces: "M3 7h18v14H3zM3 11h18M9 7V3h6v4",
  members: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2m20 0v-2a4 4 0 0 0-3-3.87M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0m3-3.87a4 4 0 0 1 0 7.75",
  tags: "M3 3h8l10 10-8 8L3 11zM7.5 7.5h.01",
  permissions: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM9 12l2 2 4-4",
  templates: "M4 3h16v18H4zM8 8h8m-8 4h8m-8 4h5",
  automations: "M13 2 4 14h7l-1 8 9-12h-7z",
  mcpApps: "M3 4h18v16H3zM3 9h18m-11 5 2 2 4-4",
  webhooks: "M5 19a10 10 0 0 1 0-14m3 11a6 6 0 0 1 0-8m8 0a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14m-5-7a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  portability: "M3 8h17m-4-4 4 4-4 4M21 16H4m4-4-4 4 4 4",
  audit: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6m-11 7 2 2 4-4",
  ops: "M20 5c0 4-16 4-16 0s16-4 16 0v14c0 4-16 4-16 0V5m0 7c0 4 16 4 16 0",
};

export function SettingsPage({
  token, spaceId = null, spaceName = "", initialTab, initialObject = null, initialPrincipalId = null,
  busyImport, themePref, onChangeTheme, appearance, onUpdateAppearance, spaces, spaceSettingsId, onSpaceSettingsDeleted,
  onRefreshSpaces, onTagsChanged, onClose, journalNodes,
  onPickVault, onNavigateNode, onDataChanged, onImported, onSelectTab, onOpenSpaceSettingsLink,
}: SettingsPageProps) {
  const initialSelection = normalizeSettingsTab(initialTab ?? "general");
  const [tab, setTab] = useState(initialSelection);
  const [permissionPrincipal, setPermissionPrincipal] = useState(initialPrincipalId);
  const [searchQuery, setSearchQuery] = useState("");
  const [appearanceNotice, setAppearanceNotice] = useState<{ tab: SettingsTab; text: string; error?: boolean }>();
  const searchRef = useRef<HTMLInputElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const panelId = useId();
  const groups = useMemo(() => filterSettingsGroups(searchQuery), [searchQuery]);
  const singleMatch = singleMatchingSettingsTab(groups);
  const section = settingsSection(tab);
  const group = SETTINGS_GROUPS.find((entry) => entry.items.some((item) => item.id === section));
  const label = group?.items.find((item) => item.id === section)?.label ?? "Agents";
  const close = onClose ?? noop;
  const feedback = appearanceNotice?.tab === tab && (
    <p className={appearanceNotice.error ? appearanceStyles.errorMsg : appearanceStyles.statusMsg} role={appearanceNotice.error ? "alert" : "status"}>
      {appearanceNotice.text}
    </p>
  );

  function updateAppearance(patch: Partial<AppearanceSettings>, text: string) {
    const notice = { tab, text };
    setAppearanceNotice(notice);
    void onUpdateAppearance?.(patch).catch((err) => {
      setAppearanceNotice((current) => current === notice ? {
        tab, text: err instanceof Error ? err.message : "同步偏好到服务端失败（已在本地生效）", error: true,
      } : current);
    });
  }

  useEffect(() => {
    setTab(initialSelection);
    setSearchQuery((query) => {
      const nextSection = settingsSection(initialSelection);
      const filtered = filterSettingsGroups(query);
      return filtered.some((entry) => entry.items.some((item) => item.id === nextSection)) ? query : "";
    });
  }, [initialSelection]);
  useEffect(() => setPermissionPrincipal(initialPrincipalId), [initialObject, initialPrincipalId]);

  function selectTab(next: SettingsTab, principalId: string | null = null) {
    if (next === tab && !spaceSettingsId) return;
    setAppearanceNotice(undefined);
    setTab(next);
    onSelectTab?.(next, principalId);
  }

  function search(value: string) {
    setSearchQuery(value);
    const match = singleMatchingSettingsTab(filterSettingsGroups(value));
    if (match && match !== section) selectTab(match);
  }

  function navigateNode(nodeId: string) {
    close();
    onNavigateNode?.(nodeId);
  }

  return (
    <div className={styles.page} data-testid="workspace-settings-modal">
      <nav ref={navRef} className={styles.sidebar} aria-label="系统设置导航">
        <div className={styles.sidebarHeader}><h2 className={styles.sidebarTitle}>系统设置</h2></div>
        <div className={styles.searchBox}>
          <svg className={styles.searchIcon} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8" /><path d="m21 21-4.3-4.3" />
          </svg>
          <input
            ref={searchRef}
            type="search"
            className={styles.searchInput}
            value={searchQuery}
            onChange={(event) => search(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && searchQuery) {
                event.preventDefault();
                event.stopPropagation();
                search("");
              }
              if (event.key === "Enter" && singleMatch) {
                navRef.current?.querySelector<HTMLElement>(`[data-testid="settings-tab-${singleMatch}"]`)?.focus();
              }
            }}
            placeholder="搜索设置…"
            aria-label="搜索设置"
          />
          {searchQuery && (
            <IconButton type="button" size="sm" className={styles.searchClearBtn} onClick={() => { search(""); searchRef.current?.focus(); }} aria-label="清除搜索">
              <XIcon size={16} />
            </IconButton>
          )}
        </div>
        <div className={styles.navScroll}>
          {!groups.length && <p className={styles.navEmpty} role="status">未找到匹配的设置项</p>}
          {groups.map((entry) => (
            <div key={entry.label} className={styles.group} role="group" aria-label={entry.label}>
              <p className={styles.groupLabel}>{entry.label}</p>
              {entry.items.map((item) => (
                <button key={item.id} type="button" className={styles.tabBtn} onClick={() => selectTab(item.id)}
                  aria-current={section === item.id ? "page" : undefined} aria-controls={panelId} data-testid={`settings-tab-${item.id}`}>
                  <svg className={styles.tabIcon} width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={NAV_PATHS[item.id]} />
                  </svg>
                  <span className={styles.tabLabel}>{item.label}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </nav>

      <div className={styles.content}>
        <div className={styles.contentTopBar}>
          <div className={styles.contentHeading}>
            <span className={styles.contentCrumb}>
              {group?.label ?? "系统设置"}
              <span className={styles.contentCrumbSep} aria-hidden>/</span>
              <span className={styles.contentCrumbCurrent}>{label}</span>
            </span>
            {group && <p className={styles.contentScope}>{group.scope}</p>}
          </div>
          <IconButton type="button" size="sm" onClick={close} aria-label={`关闭${WORKSPACE_LABEL}设置`} title="关闭 (Esc)">
            <XIcon size={16} />
          </IconButton>
        </div>
        <div id={panelId} className={styles.panelHost} data-testid={`settings-panel-${section}`}>
          <Suspense fallback={<LoadingSkeleton label="正在加载设置…" />}>
            {section === "account" && <AccountPanel token={token} />}
            {(section === "preferences" || section === "shortcuts") && (
              !appearance ? <LoadingSkeleton label="正在读取个人偏好…" /> : section === "preferences"
                ? <PreferencesPanel themePref={themePref} onChangeTheme={onChangeTheme} appearance={appearance} updateAppearance={updateAppearance}
                    feedback={feedback} journal={journalNodes && spaces ? { token, spaces, nodes: journalNodes } : undefined} />
                : <ShortcutsPanel appearance={appearance} updateAppearance={updateAppearance} feedback={feedback} />
            )}
            {section === "general" && <WorkspaceGeneralPanel token={token} />}
            {section === "spaces" && (spaceSettingsId ? (
              <SpaceSettingsPage key={spaceSettingsId} token={token} spaceId={spaceSettingsId} onSpaceChanged={onRefreshSpaces ?? noop}
                onSpaceDeleted={onSpaceSettingsDeleted} onBack={() => selectTab("spaces")} />
            ) : (
              <SpacesPanel token={token} spaceId={spaceId} embedded onSpaceChanged={onRefreshSpaces} onNavigate={onOpenSpaceSettingsLink} />
            ))}
            {section === "members" && <MembersPanel token={token} embedded onOpenPermissions={(principalId) => {
              setPermissionPrincipal(principalId);
              selectTab("permissions", principalId);
            }} />}
            {section === "tags" && <TagsPanel token={token} embedded onRefreshSpaces={onRefreshSpaces} onTagsChanged={onTagsChanged} />}
            {section === "agents" && (
              <div className={styles.legacyNotice}>
                <h2>Agents</h2>
                <p>在 Agents 页面管理 Agent、凭据及全局急停。</p>
                <AppLink to={{ kind: "agents" }} onClick={(event) => {
                  event.preventDefault();
                  navigate({ kind: "agents" }, { replace: true, state: {} });
                }}>前往 Agents</AppLink>
              </div>
            )}
            {section === "permissions" && (
              <PermissionsMatrix token={token} embedded initialObject={initialObject} initialPrincipalId={permissionPrincipal}
                onClose={close} onNavigateNode={onNavigateNode ? navigateNode : undefined} onPermissionsChanged={onDataChanged} />
            )}
            {section === "webhooks" && <WebhookPanel token={token} embedded onClose={close} />}
            {section === "automations" && <AutomationsPanel key={spaceId ?? ""} token={token} spaceId={spaceId} spaceName={spaceName} />}
            {section === "templates" && (
              <TemplatesPromptsPanel key={spaceId ?? ""} token={token} spaceId={spaceId} spaceName={spaceName} onDataChanged={onDataChanged ?? noop}
                onNavigateNode={onNavigateNode ?? noop} onClose={close} />
            )}
            {section === "mcpApps" && <McpAppsPanel token={token} />}
            {(section === "portability" || section === "ops" || section === "audit") && (
              <PortabilityModal key={section} token={token} spaceId={spaceId} spaceName={spaceName} spaces={spaces}
                initialTab={section === "portability" ? tab === "export" ? "export" : "notion" : section}
                embedded hideTabs={section !== "portability"} busyImport={busyImport} onPickVault={onPickVault}
                onClose={close} onImported={onImported ?? noop} />
            )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}

export default SettingsPage;
