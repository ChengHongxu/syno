import { Suspense, useMemo, useState } from "react";
import type { ComponentType, MouseEvent, RefObject } from "react";
import type { BlockIdExport } from "@syno/editor";
import { Modal } from "@syno/ui";
import { findCaptureInbox, loadCaptureInbox } from "../../capture/capture-inbox.ts";
import { LoadingSkeleton } from "../../components/LoadingSkeleton.tsx";
import {
  AgentIcon,
  BoltIcon,
  CalendarIcon,
  CheckSquareIcon,
  FileDocIcon,
  MoonIcon,
  SettingsIcon,
  SunIcon,
  TableIcon,
  TrashIcon as LucideTrashIcon,
} from "../../components/icons.tsx";
import type {
  FilterMode as SearchFilterMode,
  PaletteCommand,
} from "../../editor/search/SearchPalette.tsx";
import type { InboxCounts } from "../../proposals/ProposalInbox.tsx";
import type { InitialMemoryState } from "../../proposals/memory-inbox.ts";
import { navigate } from "../../router/router.ts";
import { useWorkspacePresence } from "../../state/presenceStore.ts";
import { CAPTURE_NOTEBOOK_TITLE, DISPATCH_TASK_LABEL } from "../../lib/domain-labels.ts";
import { callOp, invalidateOpCache } from "../../lib/api.ts";
import type { PageStyle } from "../../lib/doc-cache.ts";
import { resolveEffectiveTheme, type ThemePref } from "../../lib/theme.ts";
import type { AppearanceSettings } from "../../settings/PreferencesPanel.tsx";
import { filterNodesBySpace } from "../space-scope.ts";
import { InboxIcon } from "./icons.tsx";
import { AgentPage, GraphPage, lazyPanel, ProposalInbox } from "./lazyPanels.ts";
import { pageRoute, WORKSPACE_OVERLAY_TITLES, type ModalRoute } from "./routes.ts";
import overlayStyles from "./WorkspaceOverlayModal.module.css";
import type {
  AgentDispatchDetail,
  CaptureRequest,
  NavNode,
  NodePermTarget,
  Notice,
  SettingsTarget,
  ShareTarget,
  SpaceRow,
} from "./types.ts";

function lazyModal<M, P extends object>(load: () => Promise<M>, pick: (module: M) => ComponentType<P>) {
  const Panel = lazyPanel(load, pick);
  const Modal = (props: P) => (
    <Suspense fallback={null}>
      <Panel {...props} />
    </Suspense>
  );
  return Object.assign(Modal, { preload: Panel.preload });
}

const noop = () => {};

const QuickCapture = lazyModal(() => import("../../capture/QuickCapture.tsx"), (m) => m.default);
const SearchPalette = lazyModal(() => import("../../editor/search/SearchPalette.tsx"), (m) => m.default);
const NodePermissionsModal = lazyModal(() => import("../../permissions/NodePermissionsModal.tsx"), (m) => m.NodePermissionsModal);
const ShareModal = lazyModal(() => import("../../share/ShareModal.tsx"), (m) => m.ShareModal);
const WorkspaceSettingsModal = lazyPanel(() => import("../../settings/WorkspaceSettingsModal.tsx"), (m) => m.default);
const TrashModal = lazyModal(() => import("../TrashModal.tsx"), (m) => m.default);
const MoveNodeModal = lazyModal(() => import("../MoveNodeModal.tsx"), (m) => m.default);
const SinglePageExportModal = lazyModal(() => import("../SinglePageExportModal.tsx"), (m) => m.SinglePageExportModal);
const WorkspaceAccountMenu = lazyModal(() => import("../WorkspaceAccountMenu.tsx"), (m) => m.default);
const AgentQuickStartModal = lazyModal(() => import("../../agents/AgentQuickStartModal.tsx"), (m) => m.default);
const AgentTaskDispatchModal = lazyModal(() => import("../../agents/AgentTaskDispatchModal.tsx"), (m) => m.default);

function OverlayLoading({ label }: { label: string }) {
  return <div className={overlayStyles.loading}><LoadingSkeleton variant="lines" label={`正在载入${label}`} /></div>;
}

export const MODAL_PANEL_PRELOADS: Array<() => Promise<unknown>> = [
  SearchPalette.preload,
  QuickCapture.preload,
  ShareModal.preload,
  NodePermissionsModal.preload,
  WorkspaceSettingsModal.preload,
  TrashModal.preload,
  MoveNodeModal.preload,
  SinglePageExportModal.preload,
  WorkspaceAccountMenu.preload,
];

function PalettePlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M8 3.25v9.5M3.25 8h9.5" />
    </svg>
  );
}

function FullWidthIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 5 2 8l3 3" />
      <path d="M11 5l3 3-3 3" />
      <path d="M2 8h12" />
    </svg>
  );
}

function PaletteHomeIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M2.5 7.5 8 2.75l5.5 4.75" />
      <path d="M4 6.5V13a.75.75 0 0 0 .75.75h6.5A.75.75 0 0 0 12 13V6.5" />
    </svg>
  );
}

function PaletteGraphIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="4" cy="4" r="2" />
      <circle cx="12" cy="4.5" r="2" />
      <circle cx="8" cy="12" r="2" />
      <path d="m5.8 4.9 4.2-.3M4.9 5.8 7 10.3M11.1 6.3 9 10.3" />
    </svg>
  );
}

export interface ShellModalsProps {
  token: string;
  principalId: string;
  spaces: SpaceRow[];
  spaceName: string;
  spaceNameById: Record<string, string>;
  nodeTitleById: Record<string, string>;
  defaultSpaceId: string | null;
  nodes: NavNode[];
  activeNode: NavNode | null;
  docTitle: string;
  activePageStyle: PageStyle;
  activeHasChildren: boolean;
  themePref: ThemePref;
  appearance: AppearanceSettings | null;
  onUpdateAppearance: (patch: Partial<AppearanceSettings>) => Promise<void>;
  busy: "export" | "import" | null;
  singleExporting: boolean;
  accountButtonRef: RefObject<HTMLButtonElement | null>;

  accountMenuOpen: boolean;
  onCloseAccountMenu: () => void;
  onOpenSettingsLink: (event: MouseEvent<HTMLAnchorElement>) => void;
  onChangeTheme: (pref: ThemePref) => void;
  onLogout: () => void;


  searchMounted: boolean;
  searchOpen: boolean;
  searchInitialMode: SearchFilterMode;
  searchOpenSeq: number;
  onCloseSearch: () => void;
  onPickMemory: (memoryId: string) => void;
  onCreateDoc: () => void;
  onCreateCollection: () => void;
  onToggleFullWidth: () => void;
  onGoHome: () => void;
  onTodayJournal: () => void;
  onOpenCalendar: () => void;
  onOpenTasks: () => void;


  capture: CaptureRequest | null;
  onCloseCapture: () => void;
  onCaptureQueued: () => void;

  shareTarget: ShareTarget | null;
  onCloseShare: () => void;

  nodePermTarget: NodePermTarget | null;
  onCloseNodePerm: () => void;

  settings: (SettingsTarget & { spaceId: string | null; spaceName: string }) | null;
  spaceSettingsId: string | null;
  onSpaceSettingsDeleted: (spaceId: string) => void;
  onOpenSettings: (target: SettingsTarget) => void;
  onSelectSettingsTab: (tab: SettingsTarget["tab"], principalId?: string | null) => void;
  onCloseRouteModal: () => void;
  onCloseDrawer: () => void;
  onRefreshSpaces: () => Promise<void>;

  workspaceOverlay: Extract<ModalRoute, { kind: "inbox" | "agents" | "graph" }> | null;
  initialMemoryState?: InitialMemoryState;
  tagRefreshVersion: number;
  onInboxApplied: () => void;
  getInboxNodePath: (nodeId: string) => string | undefined;
  onInboxCountsChange: (counts: InboxCounts) => void;
  agentRefreshKey: number;
  onDispatchAgent: (agentId?: string) => void;

  trashOpen: boolean;
  onOpenTrash: () => void;
  onCloseTrash: () => void;

  agentQuickStartOpen: boolean;
  onOpenAgentQuickStart: () => void;
  onCloseAgentQuickStart: () => void;

  agentDispatch: AgentDispatchDetail | null;
  onOpenAgentDispatch: () => void;
  onCloseAgentDispatch: () => void;
  onRefreshAgents: () => void;

  moveTargetNode: NavNode | null;
  onMoveNode: (
    nodeId: string,
    opts: { parentId?: string | null; spaceId?: string },
  ) => Promise<void>;
  onCloseMoveTarget: () => void;

  singleExportOpen: boolean;
  onExportDoc: (blockIds: BlockIdExport, includeSubpages: boolean) => void;
  onCloseSingleExport: () => void;

  onOpenGraph: (mode?: "global" | "local") => void;
  onOpenInbox: () => void;

  onOpenById: (nodeId: string, blockId?: string | null) => void;
  onTagsChanged: () => void;
  onNotice: (notice: Notice) => void;
}

export default function ShellModals(props: ShellModalsProps) {
  const {
    token,
    principalId,
    spaces,
    spaceName,
    spaceNameById,
    nodeTitleById,
    defaultSpaceId,
    nodes,
    activeNode,
    docTitle,
    activePageStyle,
    activeHasChildren,
    themePref,
    appearance,
    onUpdateAppearance,
    busy,
    singleExporting,
    accountButtonRef,
    accountMenuOpen,
    onCloseAccountMenu,
    onOpenSettingsLink,
    onChangeTheme,
    onLogout,
    searchMounted,
    searchOpen,
    searchInitialMode,
    searchOpenSeq,
    onCloseSearch,
    onPickMemory,
    onCreateDoc,
    onCreateCollection,
    onToggleFullWidth,
    onGoHome,
    onTodayJournal,
    onOpenCalendar,
    onOpenTasks,
    capture,
    onCloseCapture,
    onCaptureQueued,
    shareTarget,
    onCloseShare,
    nodePermTarget,
    onCloseNodePerm,
    settings,
    spaceSettingsId,
    onSpaceSettingsDeleted,
    onOpenSettings,
    onSelectSettingsTab,
    onCloseRouteModal,
    onCloseDrawer,
    onRefreshSpaces,
    workspaceOverlay,
    initialMemoryState,
    tagRefreshVersion,
    onInboxApplied,
    getInboxNodePath,
    onInboxCountsChange,
    agentRefreshKey,
    onDispatchAgent,
    trashOpen,
    onOpenTrash,
    onCloseTrash,
    agentQuickStartOpen,
    onOpenAgentQuickStart,
    onCloseAgentQuickStart,
    agentDispatch,
    onOpenAgentDispatch,
    onCloseAgentDispatch,
    onRefreshAgents,
    moveTargetNode,
    onMoveNode,
    onCloseMoveTarget,
    singleExportOpen,
    onExportDoc,
    onCloseSingleExport,
    onOpenGraph,
    onOpenInbox,
    onOpenById,
    onTagsChanged,
    onNotice,
  } = props;

  const [captureFromPalette, setCaptureFromPalette] = useState(false);
  const presence = useWorkspacePresence(token);
  const closeCapture = () => {
    setCaptureFromPalette(false);
    onCloseCapture();
  };

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const effectiveTheme = resolveEffectiveTheme(themePref);
    const openSettings = (tab: SettingsTarget["tab"], object: string | null = null) => {
      onCloseTrash();
      onCloseDrawer();
      onOpenSettings({ tab, object, principalId: null });
    };
    const list: PaletteCommand[] = [
      { id: "journal-today", commandId: "journal.today", label: "打开今日日记", hint: "打开或新建今天的日记", icon: <FileDocIcon size={16} />,
        keywords: "journal today diary 日记 今天", run: onTodayJournal },
      { id: "open-calendar", commandId: "calendar.open", label: "打开日历", hint: "浏览日记与任务到期日", icon: <CalendarIcon size={16} />,
        keywords: "calendar month 日历 月历", run: onOpenCalendar },
      { id: "open-tasks", commandId: "tasks.open", label: "打开任务", hint: "查看个人任务数据库", icon: <CheckSquareIcon size={16} />,
        keywords: "tasks board 任务 待办 看板", run: onOpenTasks },
      {
        id: "new-doc",
        label: "新建文档",
        hint: "在当前空间创建空白页",
        icon: <PalettePlusIcon />,
        keywords: "new doc page xinjian 新建 文档 页面",
        run: onCreateDoc,
      },
      {
        id: "new-collection",
        label: "新建数据库",
        hint: "创建多视图数据库",
        icon: <TableIcon size={16} />,
        keywords: "new database collection table shujuku 新建 数据库 集合",
        run: onCreateCollection,
      },
      {
        id: "toggle-theme",
        label: "切换深色 / 浅色主题",
        hint: effectiveTheme === "dark" ? "当前：深色 → 切换浅色" : "当前：浅色 → 切换深色",
        icon: effectiveTheme === "dark" ? <SunIcon size={16} /> : <MoonIcon size={16} />,
        keywords: "theme dark light zhuti 主题 深色 浅色 暗色 亮色",
        run: () => {
          onChangeTheme(effectiveTheme === "dark" ? "light" : "dark");
        },
      },
      {
        id: "open-settings",
        label: "打开工作区设置",
        hint: "成员、Agent、权限与导入导出",
        icon: <SettingsIcon size={16} />,
        keywords: "settings workspace shezhi 设置 工作区",
        run: () => openSettings("general", activeNode ? `node:${activeNode.id}` : null),
      },
      {
        id: "connect-agent",
        label: "3 分钟接入 Agent",
        hint: "创建 Agent、签发 PAT 并复制 MCP 配置",
        icon: <AgentIcon size={16} />,
        keywords: "agent mcp connect claude cursor onboarding jieru 接入 智能体 助手",
        run: onOpenAgentQuickStart,
      },
      {
        id: "dispatch-agent-task",
        label: DISPATCH_TASK_LABEL,
        hint: activeNode ? `针对「${activeNode.title || "当前页"}」发起协作` : "向已启用 Agent 发送可审计任务指令",
        icon: <AgentIcon size={16} />,
        keywords: "agent task dispatch mention paifa 派发 任务 委托 助手 智能体",
        run: onOpenAgentDispatch,
      },
      {
        id: "quick-capture",
        label: "快速捕获",
        hint: `将闪念、待办或摘录存入${CAPTURE_NOTEBOOK_TITLE}`,
        icon: <BoltIcon size={16} />,
        commandId: "capture.open",
        keywords: "quick capture kuaibu 快速捕获 速记 闪念 待办 摘录",
        run: () => setCaptureFromPalette(true),
      },
      {
        id: "open-capture-notebook",
        label: `打开${CAPTURE_NOTEBOOK_TITLE}`,
        hint: "整理当前空间捕获的内容",
        icon: <FileDocIcon size={16} />,
        keywords: "capture notebook sujiben 速记本 收集箱",
        run: async () => {
          try {
            const notebook = defaultSpaceId && (findCaptureInbox(nodes, defaultSpaceId) ?? await loadCaptureInbox(callOp, defaultSpaceId, token));
            if (notebook) onOpenById(notebook.id);
            else setCaptureFromPalette(true);
          } catch (error) {
            onNotice({ title: `无法打开${CAPTURE_NOTEBOOK_TITLE}`, hint: error instanceof Error ? error.message : undefined });
          }
        },
      },
      {
        id: "open-inbox",
        label: "打开收件箱",
        hint: "查看提案、提及、过期知识与异常执行",
        icon: <InboxIcon />,
        commandId: "inbox.open",
        keywords: "inbox shoujianxiang 收件箱",
        run: onOpenInbox,
      },
      {
        id: "open-graph",
        commandId: "graph.open",
        label: "打开知识图谱",
        hint: "可视化查看页面双向链接与当前页邻域关系",
        icon: <PaletteGraphIcon />,
        keywords: "graph knowledge map links network tupu 图谱 知识图谱 关系图 双链",
        run: () => onOpenGraph("global"),
      },
      {
        id: "open-trash",
        label: "打开回收站",
        hint: "还原或彻底删除已删除页面",
        icon: <LucideTrashIcon size={16} />,
        keywords: "trash bin huishouzhan 回收站 删除 还原",
        run: onOpenTrash,
      },
    ];

    if (activeNode && activeNode.type !== "collection") {
      list.push({
        id: "toggle-full-width",
        label: "切换全宽页面",
        hint: activePageStyle.fullWidth ? "恢复标准阅读宽度" : "展开为全宽画布",
        icon: <FullWidthIcon />,
        keywords: "fullwidth width quankuan 全宽 宽屏 排版",
        run: onToggleFullWidth,
      });
    }

    list.push({
      id: "go-home",
      label: "返回首页",
      hint: "打开工作台首页概览",
      icon: <PaletteHomeIcon />,
      keywords: "home dashboard shouye 首页 工作台",
      run: onGoHome,
    });

    for (const [tab, label, hint, keywords] of [
      ["automations", "自动化规则", "设置工作区触发条件与操作", "automation rules 自动化 规则"],
      ["templates", "模板与 Prompt", "管理工作区模板与提示词", "template prompt 模板 提示词"],
      ["mcpApps", "MCP Apps", "管理工作区的 MCP 应用", "mcp apps 应用"],
    ] as const) {
      list.push({
        id: tab,
        label,
        hint,
        group: "扩展与自动化",
        icon: <SettingsIcon size={16} />,
        keywords: `extension plugin 扩展 插件 ${keywords}`,
        run: () => openSettings(tab),
      });
    }

    return list;
  }, [
    onTodayJournal,
    onOpenCalendar,
    onOpenTasks,
    themePref,
    token,
    nodes,
    defaultSpaceId,
    onOpenById,
    onNotice,
    activeNode,
    activePageStyle.fullWidth,
    onCreateDoc,
    onCreateCollection,
    onChangeTheme,
    onCloseDrawer,
    onCloseTrash,
    onOpenSettings,
    onOpenAgentQuickStart,
    onOpenAgentDispatch,
    onOpenGraph,
    onOpenInbox,
    onOpenTrash,
    onToggleFullWidth,
    onGoHome,
  ]);


  return (
    <>
      {accountMenuOpen && (
        <WorkspaceAccountMenu token={token} themePref={themePref} triggerRef={accountButtonRef}
          onChangeTheme={onChangeTheme} onOpenSettings={onOpenSettingsLink}
          onLogout={onLogout} onClose={onCloseAccountMenu} />
      )}

      {searchMounted && (
        <SearchPalette
          open={searchOpen}
          initialFilterMode={searchInitialMode}
          openSeq={searchOpenSeq}
          token={token}
          spaceName={spaceName}
          spaces={spaces}
          nodes={nodes}
          commands={paletteCommands}
          onClose={onCloseSearch}
          onPickMemory={onPickMemory}
          onPick={(id, blockId) => {
            onCloseSearch();
            onOpenById(id, blockId);
          }}
        />
      )}

      {(capture || captureFromPalette) && (
        <QuickCapture
          token={token}
          principalId={principalId}
          spaces={spaces}
          spaceId={capture?.spaceId ?? defaultSpaceId}
          nodes={nodes}
          initial={capture?.draft}
          onClose={closeCapture}
          onSaved={noop}
          onQueued={onCaptureQueued}
          onOpenInbox={(id) => {
            closeCapture();
            onOpenById(id);
          }}
        />
      )}

      {shareTarget && (
        <ShareModal
          token={token}
          nodeId={shareTarget.nodeId}
          spaceId={shareTarget.spaceId}
          initialTab={shareTarget.tab}
          spaceName={spaceNameById[shareTarget.spaceId] ?? spaceName}
          nodeTitle={activeNode?.title}
          anchorRect={shareTarget.anchorRect ?? null}
          onOpenFullMatrix={(object) =>
            onOpenSettings({ tab: "permissions", object, principalId: null })
          }
          onClose={onCloseShare}
        />
      )}

      {nodePermTarget && (
        <NodePermissionsModal
          token={token}
          nodeId={nodePermTarget.nodeId}
          initialTab={nodePermTarget.tab}
          onClose={onCloseNodePerm}
          onOpenFullMatrix={(obj) => {
            onOpenSettings({
              tab: "permissions",
              object: obj,
              principalId: null,
            });
          }}
        />
      )}

      {workspaceOverlay && (
        <Modal open onClose={onCloseRouteModal} aria-label={WORKSPACE_OVERLAY_TITLES[workspaceOverlay.kind]}
          className={workspaceOverlay.kind === "graph" ? `${overlayStyles.frame} ${overlayStyles.graph}` : overlayStyles.frame}>
          <Suspense fallback={<OverlayLoading label={WORKSPACE_OVERLAY_TITLES[workspaceOverlay.kind]} />}>
            {workspaceOverlay.kind === "inbox" && (
              <ProposalInbox
                key={initialMemoryState?.memoryId ?? "inbox"}
                token={token}
                spaces={spaces}
                activeSpaceId={defaultSpaceId}
                initialMemoryState={initialMemoryState}
                tagRefreshVersion={tagRefreshVersion}
                getNodePath={getInboxNodePath}
                onApplied={onInboxApplied}
                onNavigateNode={onOpenById}
                onCountsChange={onInboxCountsChange}
              />
            )}
            {workspaceOverlay.kind === "agents" && (
              <AgentPage
                token={token}
                presence={presence}
                agentRefreshKey={agentRefreshKey}
                onDispatchAgent={onDispatchAgent}
                onOpenPermissions={(id) => onOpenSettings({ tab: "permissions", object: null, principalId: id })}
              />
            )}
            {workspaceOverlay.kind === "graph" && (
              <GraphPage token={token} spaceId={workspaceOverlay.spaceId} activeNodeId={workspaceOverlay.focus ?? activeNode?.id}
                initialMode={workspaceOverlay.mode} onOpenNode={(id, spaceId) => navigate(pageRoute({ id, spaceId }))} />
            )}
          </Suspense>
        </Modal>
      )}

      {settings && (
        <Suspense fallback={
          <Modal open onClose={onCloseRouteModal} aria-label="工作区设置" className={overlayStyles.frame}>
            <OverlayLoading label="工作区设置" />
          </Modal>
        }>
          <WorkspaceSettingsModal
            token={token}
            spaceId={settings.spaceId}
            spaceName={settings.spaceName}
            spaces={spaces}
            journalNodes={nodes}
            themePref={themePref}
            appearance={appearance}
            onUpdateAppearance={onUpdateAppearance}
            onChangeTheme={onChangeTheme}
            onRefreshSpaces={onRefreshSpaces}
            onTagsChanged={onTagsChanged}
            initialTab={settings.tab}
            spaceSettingsId={spaceSettingsId}
            onSpaceSettingsDeleted={onSpaceSettingsDeleted}
            initialObject={settings.object}
            initialPrincipalId={settings.principalId}
            busyImport={busy !== null}
            onClose={onCloseRouteModal}
            onSelectTab={onSelectSettingsTab}
            onOpenSpaceSettingsLink={onOpenSettingsLink}
            onNavigateNode={onOpenById}
            onDataChanged={noop}
            onImported={(rootId) => {
              invalidateOpCache(token, ["node.list", "space.list"]);
              if (rootId) onOpenById(rootId);
            }}
          />
        </Suspense>
      )}

      {trashOpen && (
        <TrashModal
          token={token}
          spaces={spaceNameById}
          nodeTitleById={nodeTitleById}
          onClose={onCloseTrash}
          onRestored={(restored) => {
            onNotice({ title: `已从回收站恢复「${restored.title || "无标题"}」` });
          }}
          onOpenNode={(nodeId) => {
            onCloseTrash();
            onOpenById(nodeId);
          }}
        />
      )}

      {agentQuickStartOpen && (
        <AgentQuickStartModal
          open={agentQuickStartOpen}
          token={token}
          onClose={onCloseAgentQuickStart}
          onAgentCreated={onRefreshAgents}
        />
      )}

      {agentDispatch && (
        <AgentTaskDispatchModal
          open
          token={token}
          nodeId={agentDispatch.nodeId ?? null}
          nodeTitle={agentDispatch.nodeTitle ?? null}
          spaceId={agentDispatch.spaceId ?? null}
          spaceName={agentDispatch.spaceId ? (spaceNameById[agentDispatch.spaceId] ?? spaceName) : ""}
          presence={presence}
          initialAgentId={agentDispatch.agentId}
          initialInstruction={agentDispatch.instruction}
          onClose={onCloseAgentDispatch}
          onConnectAgent={onOpenAgentQuickStart}
          onDispatched={(res) => {
            onRefreshAgents();
            onNotice({
              title: `已向 ${res.agentName} 创建任务 #${res.taskId.slice(-6)}`,
              hint: res.nodeId ? "已加入任务队列，并添加到页面待办" : "可在 Agents 的任务队列查看进度",
            });
          }}
        />
      )}

      {moveTargetNode && (
        <MoveNodeModal
          node={moveTargetNode}
          nodes={filterNodesBySpace(nodes, moveTargetNode.spaceId ?? defaultSpaceId)}
          spaceName={
            moveTargetNode.spaceId
              ? (spaceNameById[moveTargetNode.spaceId] ?? spaceName)
              : spaceName
          }
          onMove={async (targetParentId) => {
            await onMoveNode(moveTargetNode.id, {
              parentId: targetParentId,
              spaceId: moveTargetNode.spaceId,
            });
          }}
          onClose={onCloseMoveTarget}
        />
      )}

      {singleExportOpen && activeNode && (
        <SinglePageExportModal
          open={singleExportOpen}
          nodeTitle={docTitle || "无标题"}
          hasChildren={activeHasChildren}
          exporting={singleExporting}
          onExport={({ blockIds, includeSubpages }) => {
            onExportDoc(blockIds, includeSubpages);
          }}
          onClose={() => {
            if (!singleExporting) onCloseSingleExport();
          }}
        />
      )}

    </>
  );
}
