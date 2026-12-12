import { Suspense, useMemo } from "react";
import type { ComponentType, RefObject } from "react";
import type { BlockIdExport } from "@syno/editor";
import type { CaptureDraft } from "../../capture/capture-blocks.ts";
import {
  AgentIcon,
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
import type { PageStyle } from "../../lib/doc-cache.ts";
import { resolveEffectiveTheme, type ThemePref } from "../../lib/theme.ts";
import type { CategoryTab as InboxCategoryTab, InboxCounts } from "../../proposals/ProposalInbox.tsx";
import { filterNodesBySpace } from "../space-scope.ts";
import { lazyPanel } from "./lazyPanels.ts";
import type {
  NavNode,
  NodePermTarget,
  Notice,
  SettingsState,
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

const QuickCapture = lazyModal(() => import("../../capture/QuickCapture.tsx"), (m) => m.default);
const SearchPalette = lazyModal(() => import("../../editor/search/SearchPalette.tsx"), (m) => m.default);
const AllPagesModal = lazyModal(() => import("../AllPagesModal.tsx"), (m) => m.default);
const ProposalInbox = lazyModal(() => import("../../proposals/ProposalInbox.tsx"), (m) => m.default);
const NodePermissionsModal = lazyModal(() => import("../../permissions/NodePermissionsModal.tsx"), (m) => m.NodePermissionsModal);
const ShareModal = lazyModal(() => import("../../share/ShareModal.tsx"), (m) => m.ShareModal);
const WorkspaceSettingsModal = lazyModal(() => import("../../settings/WorkspaceSettingsModal.tsx"), (m) => m.default);
const TrashModal = lazyModal(() => import("../TrashModal.tsx"), (m) => m.default);
const MoveNodeModal = lazyModal(() => import("../MoveNodeModal.tsx"), (m) => m.default);
const SinglePageExportModal = lazyModal(() => import("../SinglePageExportModal.tsx"), (m) => m.SinglePageExportModal);
const WorkspaceAccountMenu = lazyModal(() => import("../WorkspaceAccountMenu.tsx"), (m) => m.default);
const AgentQuickStartModal = lazyModal(() => import("../../agents/AgentQuickStartModal.tsx"), (m) => m.default);
const AgentTaskDispatchModal = lazyModal(() => import("../../agents/AgentTaskDispatchModal.tsx"), (m) => m.default);
const GraphViewModal = lazyModal(() => import("../../editor/nodelink/GraphViewModal.tsx"), (m) => m.default);

export const MODAL_PANEL_PRELOADS: Array<() => Promise<unknown>> = [
  SearchPalette.preload,
  AllPagesModal.preload,
  QuickCapture.preload,
  ProposalInbox.preload,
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
  narrow: boolean;
  collapsed: boolean;
  railWidth: number;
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
  busy: "export" | "import" | null;
  singleExporting: boolean;
  workspaceBtnRef: RefObject<HTMLButtonElement | null>;

  accountMenuOpen: boolean;
  onCloseAccountMenu: () => void;
  onSelectSpace: (spaceId: string) => void;
  onCreateSpace: (name: string) => Promise<void>;
  onChangeTheme: (pref: ThemePref) => void;
  onLogout: () => void;

  allPagesOpen: boolean;
  allPagesNodes: NavNode[];
  onCloseAllPages: () => void;

  searchMounted: boolean;
  searchOpen: boolean;
  searchInitialMode: SearchFilterMode;
  searchOpenSeq: number;
  onCloseSearch: () => void;
  onCreateDoc: () => void;
  onCreateCollection: () => void;
  onToggleFullWidth: () => void;
  onGoHome: () => void;

  inboxOpen: boolean;
  inboxTabRequest: { tab: InboxCategoryTab; version: number } | null;
  onCloseInbox: () => void;
  onInboxCountsChange: (counts: InboxCounts) => void;

  capture: Partial<CaptureDraft> | null;
  onCloseCapture: () => void;
  onCaptureQueued: () => void;

  shareTarget: ShareTarget | null;
  onCloseShare: () => void;

  nodePermTarget: NodePermTarget | null;
  onCloseNodePerm: () => void;

  settingsState: SettingsState;
  onSetSettingsState: (next: SettingsState | ((prev: SettingsState) => SettingsState)) => void;
  onCloseDrawer: () => void;
  onCloseInboxState: () => void;
  onRefreshSpaces: () => Promise<void>;
  onPickVault: () => void;

  trashOpen: boolean;
  onOpenTrash: () => void;
  onCloseTrash: () => void;

  agentQuickStartOpen: boolean;
  onOpenAgentQuickStart: () => void;
  onCloseAgentQuickStart: () => void;

  agentDispatchOpen: boolean;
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

  graphOpen: boolean;
  graphInitialMode: "global" | "local";
  onOpenGraph: (mode?: "global" | "local") => void;
  onCloseGraph: () => void;

  onOpenById: (nodeId: string) => void;
  onRefreshNodes: () => void;
  onRefreshInboxCount: () => void;
  onNotice: (notice: Notice) => void;
}

export default function ShellModals(props: ShellModalsProps) {
  const {
    token,
    principalId,
    narrow,
    collapsed,
    railWidth,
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
    busy,
    singleExporting,
    workspaceBtnRef,
    accountMenuOpen,
    onCloseAccountMenu,
    onSelectSpace,
    onCreateSpace,
    onChangeTheme,
    onLogout,
    allPagesOpen,
    allPagesNodes,
    onCloseAllPages,
    searchMounted,
    searchOpen,
    searchInitialMode,
    searchOpenSeq,
    onCloseSearch,
    onCreateDoc,
    onCreateCollection,
    onToggleFullWidth,
    onGoHome,
    inboxOpen,
    inboxTabRequest,
    onCloseInbox,
    onInboxCountsChange,
    capture,
    onCloseCapture,
    onCaptureQueued,
    shareTarget,
    onCloseShare,
    nodePermTarget,
    onCloseNodePerm,
    settingsState,
    onSetSettingsState,
    onCloseDrawer,
    onCloseInboxState,
    onRefreshSpaces,
    onPickVault,
    trashOpen,
    onOpenTrash,
    onCloseTrash,
    agentQuickStartOpen,
    onOpenAgentQuickStart,
    onCloseAgentQuickStart,
    agentDispatchOpen,
    onOpenAgentDispatch,
    onCloseAgentDispatch,
    onRefreshAgents,
    moveTargetNode,
    onMoveNode,
    onCloseMoveTarget,
    singleExportOpen,
    onExportDoc,
    onCloseSingleExport,
    graphOpen,
    graphInitialMode,
    onOpenGraph,
    onCloseGraph,
    onOpenById,
    onRefreshNodes,
    onRefreshInboxCount,
    onNotice,
  } = props;

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const effectiveTheme = resolveEffectiveTheme(themePref);
    const openSettings = (tab: SettingsState["tab"], object: string | null = null) => {
      onCloseInboxState();
      onCloseTrash();
      onCloseDrawer();
      onSetSettingsState({ open: true, tab, object, principalId: null });
    };
    const list: PaletteCommand[] = [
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
        label: "向 Agent 派发任务…",
        hint: activeNode ? `针对「${activeNode.title || "当前页"}」发起协作` : "向已启用 Agent 发送可审计任务指令",
        icon: <AgentIcon size={16} />,
        keywords: "agent task dispatch mention paifa 派发 任务 委托 助手 智能体",
        run: onOpenAgentDispatch,
      },
      {
        id: "open-graph",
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
    themePref,
    activeNode,
    activePageStyle.fullWidth,
    onCreateDoc,
    onCreateCollection,
    onChangeTheme,
    onCloseInboxState,
    onCloseDrawer,
    onCloseTrash,
    onSetSettingsState,
    onOpenAgentQuickStart,
    onOpenAgentDispatch,
    onOpenGraph,
    onOpenTrash,
    onToggleFullWidth,
    onGoHome,
  ]);

  const navigateWithOptionalBlock = (nodeId: string, blockId?: string | null) => {
    onOpenById(nodeId);
    if (blockId) {
      const nextHash = `#block-${blockId}`;
      if (window.location.hash === nextHash) {
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      } else {
        window.location.hash = nextHash;
      }
    }
  };

  return (
    <>
      {accountMenuOpen && !collapsed && (
        <WorkspaceAccountMenu
          token={token}
          spaces={spaces}
          activeSpaceId={defaultSpaceId}
          themePref={themePref}
          triggerRef={workspaceBtnRef}
          onSelectSpace={onSelectSpace}
          onCreateSpace={onCreateSpace}
          onChangeTheme={onChangeTheme}
          onOpenSettings={() => {
            onCloseInboxState();
            onSetSettingsState({
              open: true,
              tab: "general",
              object: activeNode ? `node:${activeNode.id}` : null,
              principalId: null,
            });
            onCloseDrawer();
          }}
          onLogout={onLogout}
          onClose={onCloseAccountMenu}
        />
      )}

      {allPagesOpen && (
        <AllPagesModal
          nodes={allPagesNodes}
          spaceName={spaceName}
          onClose={onCloseAllPages}
          onOpenNode={onOpenById}
        />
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
          onPick={(id, blockId) => {
            onCloseSearch();
            navigateWithOptionalBlock(id, blockId);
          }}
        />
      )}

      {inboxOpen && (
        <ProposalInbox
          token={token}
          leftOffset={narrow ? 0 : collapsed ? 48 : railWidth}
          spaces={spaces}
          activeSpaceId={defaultSpaceId}
          initialTab={inboxTabRequest?.tab}
          initialTabVersion={inboxTabRequest?.version}
          onClose={onCloseInbox}
          onApplied={() => {
            onRefreshNodes();
            onRefreshInboxCount();
          }}
          onNavigateNode={(nodeId, blockId) => {
            onCloseInbox();
            navigateWithOptionalBlock(nodeId, blockId);
          }}
          onCountsChange={onInboxCountsChange}
        />
      )}

      {capture && (
        <QuickCapture
          token={token}
          principalId={principalId}
          spaceId={defaultSpaceId}
          nodes={nodes}
          initial={capture}
          onClose={onCloseCapture}
          onSaved={onRefreshNodes}
          onQueued={onCaptureQueued}
          onOpenInbox={(id) => {
            onCloseCapture();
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
            onSetSettingsState({ open: true, tab: "permissions", object, principalId: null })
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
            onSetSettingsState({
              open: true,
              tab: "permissions",
              object: obj,
              principalId: null,
            });
          }}
        />
      )}

      {settingsState.open && (
        <WorkspaceSettingsModal
          token={token}
          spaceId={activeNode?.spaceId ?? defaultSpaceId}
          spaceName={spaceName}
          spaces={spaces}
          themePref={themePref}
          onChangeTheme={onChangeTheme}
          onRefreshSpaces={onRefreshSpaces}
          initialTab={settingsState.tab}
          initialObject={settingsState.object}
          initialPrincipalId={settingsState.principalId}
          busyImport={busy !== null}
          onClose={() => onSetSettingsState((prev) => ({ ...prev, open: false }))}
          onPickVault={onPickVault}
          onNavigateNode={onOpenById}
          onDataChanged={() => {
            onRefreshNodes();
            onRefreshInboxCount();
          }}
          onImported={(rootId) => {
            onRefreshNodes();
            if (rootId) onOpenById(rootId);
          }}
        />
      )}

      {trashOpen && (
        <TrashModal
          token={token}
          spaces={spaceNameById}
          nodeTitleById={nodeTitleById}
          onClose={onCloseTrash}
          onRestored={(restored) => {
            onRefreshNodes();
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

      {agentDispatchOpen && (
        <AgentTaskDispatchModal
          open={agentDispatchOpen}
          token={token}
          nodeId={activeNode?.id ?? null}
          nodeTitle={activeNode ? (docTitle || activeNode.title || "无标题") : null}
          spaceId={activeNode?.spaceId ?? defaultSpaceId}
          spaceName={spaceName}
          onClose={onCloseAgentDispatch}
          onConnectAgent={onOpenAgentQuickStart}
          onDispatched={(res) => {
            onRefreshAgents();
            onNotice({
              title: `已向 ${res.agentName} 创建任务 #${res.taskId.slice(-6)}`,
              hint:
                res.matchedWebhooks > 0
                  ? `已写入任务队列并触发 ${res.matchedWebhooks} 个 Webhook`
                  : res.nodeId
                    ? "已写入任务队列、审计链与文档待办提及"
                    : "已写入 Agent 任务队列与审计链",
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

      {graphOpen && (
        <GraphViewModal
          open={graphOpen}
          token={token}
          spaceId={activeNode?.spaceId ?? defaultSpaceId}
          activeNodeId={activeNode?.id ?? null}
          initialMode={graphInitialMode}
          onOpenNode={onOpenById}
          onClose={onCloseGraph}
        />
      )}
    </>
  );
}
