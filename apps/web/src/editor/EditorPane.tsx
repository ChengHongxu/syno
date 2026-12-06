import { lazy, Suspense, useCallback, useEffect, useMemo, useState, useRef } from "react";
// tippy 只给斜杠菜单 / @提及弹层用；放在编辑器里引入，别让它的 CSS 把
// 整个 vendor chunk 拖进登录页和首屏
import "tippy.js/dist/tippy.css";
import { useEditor, EditorContent, ReactNodeViewRenderer } from "@tiptap/react";
import type { EditorView } from "@tiptap/pm/view";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import {
  AuthorTrace,
  AuthorTraceKey,
  BLOCK_ID,
  BLOCK_LAST_EDIT,
  BLOCK_NODE_TYPES,
  BLOCK_PROVENANCE,
  Bookmark,
  Callout,
  CodeBlock,
  EditStamp,
  EmbedBlock,
  FileBlock,
  InlineDatabase,
  InlineMath,
  MathBlock,
  Subpage,
  SynoImage,
  TocBlock,
  inkOwner,
  lowlight,
  synoExtensions,
  synoStarterKitOptions,
  type AuthorTraceOptions,
  type MarkdownPasteEvent,
} from "@syno/editor";
import StarterKit from "@tiptap/starter-kit";
import Mention from "@tiptap/extension-mention";
import { collaborationField } from "./collab-field.ts";
import { SlashMenu } from "./slash/SlashMenu.ts";
import { createMentionSuggestion } from "./mentionSuggestion.ts";
import TitleEditor from "./TitleEditor.tsx";
import { PasteMarkdownToast } from "./PasteMarkdownToast.tsx";
import BlockHandle from "./blocks/BlockHandle.tsx";
import { CalloutView } from "./blocks/CalloutView.tsx";
import { CodeBlockView } from "./blocks/CodeBlockView.tsx";
import { ImageBlockView } from "./blocks/ImageBlockView.tsx";
import { TocBlockView } from "./blocks/TocBlockView.tsx";
import { InlineDatabaseView } from "./blocks/InlineDatabaseView.tsx";
import { InlineMathView, MathBlockView } from "./blocks/MathBlockView.tsx";
import { BookmarkBlockView } from "./blocks/BookmarkBlockView.tsx";
import { FileBlockView } from "./blocks/FileBlockView.tsx";
import { SubpageBlockView } from "./blocks/SubpageBlockView.tsx";
import {
  INLINE_DB_CREATE_EVENT,
  LINKED_DB_PICKER_EVENT,
  SUBPAGE_CREATE_EVENT,
  clearInlineDbContext,
  updateInlineDbContext,
  type InlineDbRangeRequest,
} from "./blocks/inlineDatabaseRuntime.ts";
import {
  IMAGE_PICKER_EVENT,
  updateImageRuntimeContext,
  uploadImageFile,
  type ImagePickerRequest,
} from "./blocks/imageUpload.ts";
import { PageCoverBanner, PageIdentityControls } from "./identity/PageIdentityHeader.tsx";
import type { EditorHeadingItem } from "./headings.ts";
import { readPageCover, readPageIcon, serializePageCover } from "../lib/page-identity.ts";
import { AuthorGutter, type GutterAuthor } from "./AuthorGutter.tsx";
import { BlockShortcut } from "./blocks/BlockShortcut.ts";
import { BlockSelection } from "./blocks/BlockSelection.ts";
import { InlinePlaceholder } from "./extensions/InlinePlaceholder.ts";
import {
  BLOCK_PICKER_EVENT,
  NodeLink,
  PAGE_PICKER_EVENT,
  consumePendingBlockFocus,
  insertBlockRefLink,
  insertEmbedBlock,
  insertNodeLink,
  insertUncreatedNodeLink,
  nodeRefBlockTarget,
  nodeRefHref,
  scrollToAndFlashBlock,
  setPendingBlockFocus,
  uncreatedRefTitle,
  type BlockPickerRequest,
  type PagePickerRequest,
} from "./nodelink/NodeLink.tsx";
import {
  EmbedBlockView,
  invalidateNodePreviewCache,
  updateEmbedRuntimeContext,
} from "./nodelink/EmbedBlockView.tsx";
import { BubbleToolbar } from "./BubbleToolbar.tsx";
import { authHeaders, callOp, getPrincipalId, getPrincipalSelf } from "../lib/api.ts";
import type { AgentUndoBanner } from "./AgentUndoToast.tsx";
import type { DocProposalItem } from "./InlineSuggestionsLayer.tsx";
import type { ProvenanceInfo } from "./provenanceTypes.ts";
import {
  forgetCachedDocMeta,
  getCachedDocMeta,
  putCachedDocMeta,
  readPageStyle,
  type PageStyle,
} from "../lib/doc-cache.ts";
import { openLocalMirror, type LocalMirror } from "./offline.ts";
import styles from "./EditorPane.module.css";

const MiniToc = lazy(() => import("./MiniToc.tsx"));
const ImageInsertPopover = lazy(() =>
  import("./blocks/ImageInsertPopover.tsx").then((m) => ({ default: m.ImageInsertPopover })),
);
const LinkDialog = lazy(() =>
  import("./LinkDialog.tsx").then((m) => ({ default: m.LinkDialog })),
);
const LinkedDatabaseModal = lazy(() => import("./blocks/LinkedDatabaseModal.tsx"));
const TableControls = lazy(() =>
  import("./blocks/TableControls.tsx").then((m) => ({ default: m.TableControls })),
);
const PagePicker = lazy(() =>
  import("./nodelink/PagePicker.tsx").then((m) => ({ default: m.PagePicker })),
);
const BlockPicker = lazy(() =>
  import("./nodelink/BlockPicker.tsx").then((m) => ({ default: m.BlockPicker })),
);
const DocTrustBar = lazy(() =>
  import("./DocTrustBar.tsx").then((m) => ({ default: m.DocTrustBar })),
);
const AgentUndoToast = lazy(() =>
  import("./AgentUndoToast.tsx").then((m) => ({ default: m.AgentUndoToast })),
);
const InlineSuggestionsLayer = lazy(() =>
  import("./InlineSuggestionsLayer.tsx").then((m) => ({ default: m.InlineSuggestionsLayer })),
);
const LinkHoverPreview = lazy(() =>
  import("./nodelink/LinkHoverPreview.tsx").then((m) => ({ default: m.LinkHoverPreview })),
);
const BacklinksPanel = lazy(() =>
  import("./nodelink/BacklinksPanel.tsx").then((m) => ({ default: m.BacklinksPanel })),
);

type ConnStatus = "connecting" | "connected" | "error";

export interface NodeMeta {
  id: string;
  title: string;
  spaceId: string;
  props?: Record<string, unknown>;
  reviewState?: string;
  reviewDueAt?: string | null;
  verifiedAt?: string | null;
  updatedAt?: string;
}

interface Props {
  nodeId: string;
  token: string;
  onTitleChange?: (title: string) => void;
  /** 跳到另一篇文档（反链面板、正文里的页面引用） */
  onOpenNode?: (nodeId: string) => void;
  /** onOpenNode 的别名（供内联数据库「打开完整数据库」/ 记录「在整页中打开」复用） */
  onNavigateNode?: (nodeId: string) => void;
  /** 新建未创建页或内联数据库后刷新侧栏目录树 */
  onNodesChanged?: () => void;
  /** 嵌入模式（用于 RecordPeek / RecordFullPage：隐藏页面身份头部、封面、主标题与 MiniToc） */
  embedded?: boolean;
  /** 当前文档的在线主体列表变化时回调，用于侧栏的"Agent 在线" */
  onPresenceChange?: (present: PresenceEntry[]) => void;
  /** 页面级排版样式与锁定状态（来自节点 props.pageStyle） */
  pageStyle?: PageStyle;
  /** 外层受控节点 props（图标、封面等变更立即双向同步） */
  nodeProps?: Record<string, unknown>;
  /** 更新节点 props（图标、封面等）回调；缺省时由编辑器内部直接调 node.updateProps */
  onUpdateProps?: (patch: Record<string, unknown>) => Promise<void> | void;
  /** 正文字数变化时回调给顶栏 ⋯ 菜单底部展示 */
  onWordCountChange?: (count: number) => void;
  /** node.get 返回最新节点元信息（props / updatedAt）时同步给外层 */
  onMetaLoaded?: (meta: NodeMeta) => void;
  /** 协同内容落库确认时通知外层刷新上次编辑时间 */
  onSaved?: () => void;
  /** 只读模式（向后兼容，等价于锁定态） */
  readOnly?: boolean;
  /** 外层标题同步（侧栏重命名 / 历史版本恢复） */
  externalTitle?: string | { title: string; version: number } | null;
  /** 新建空白文档时自动聚焦标题编辑器 */
  autoFocusTitle?: boolean;
  /** 标题自动聚焦完成后通知外层清理标记 */
  onTitleAutoFocused?: () => void;
  /** 当前激活高亮的评论 ID（用于 .syno-comment-mark[data-comment-active="true"]） */
  activeCommentId?: string | null;
  /** 选中正文点击气泡工具条「评论」时回调外层打开行内评论输入 */
  onRequestInlineComment?: (req: {
    nodeId: string;
    quote: string;
    blockId: string | null;
    applyMark: (commentId: string) => void;
  }) => void;
  /** 点击正文中的评论高亮锚点时通知外层展开并聚焦对应评论线程 */
  onSelectComment?: (commentId: string) => void;
  /** 外层删除某条根评论时移除正文中对应的评论高亮 mark */
  removeCommentSignal?: { commentId: string; seq: number } | null;
  /** 外层点击评论线程卡片时滚动并聚焦到正文对应评论或块 */
  focusCommentSignal?: { commentId: string; blockId: string | null; seq: number } | null;
  /** 收件箱/提案状态发生变更时通知外层刷新未读角标 */
  onInboxChanged?: () => void;
  /** 从文档内引导打开提案收件箱 */
  onOpenInbox?: () => void;
}

/** awareness 上对外可见的在线主体条目。 */
export interface PresenceEntry {
  principalId: string;
  kind: "human" | "agent" | "service";
  displayName: string;
  /** 当前活动：编辑 = 正在写入，只在线 = 正在查看。 */
  activity: "viewing" | "editing";
  nodeId?: string | null;
  op?: string;
  summary?: string;
  sessionId?: string | null;
  steps?: Array<{ op: string; summary: string; at: string }>;
}

/**
 * 保存状态。
 *
 * 「连接着」和「已经落库」是两件事：WebSocket 连着只说明改动到了服务端内存，
 * 服务端按 debounce 才投影进数据库。状态条必须分开说，否则用户看到「已同步」
 * 时以为已经存好了，其实服务端一崩这段就没了。
 */
type SaveState = "idle" | "saving" | "saved" | "failed";

interface SyncBadge {
  label: string;
  tone: "muted" | "warn" | "danger";
}

/**
 * 仅在非静默同步态展示简洁中文徽标；静默已同步态返回 null（不渲染无解释绿点）。
 */
function resolveSyncBadge(
  loadError: string | null,
  status: ConnStatus,
  localReady: boolean,
  save: SaveState,
): SyncBadge | null {
  if (loadError) return { label: "无法打开", tone: "danger" };
  if (status === "connecting") return { label: "连接中…", tone: "warn" };
  if (status === "error") {
    return localReady
      ? { label: "已离线", tone: "warn" }
      : { label: "已离线", tone: "danger" };
  }
  if (save === "saving") return { label: "同步中…", tone: "muted" };
  if (save === "failed") return { label: "同步失败，重试中", tone: "danger" };
  return null;
}

/**
 * 编辑窗格：标题 + Tiptap + Yjs + Hocuspocus。
 */
export default function EditorPane({
  nodeId,
  token,
  onTitleChange,
  onOpenNode,
  onNavigateNode,
  onNodesChanged,
  onPresenceChange,
  pageStyle,
  nodeProps,
  onUpdateProps,
  onWordCountChange,
  onMetaLoaded,
  onSaved,
  readOnly = false,
  embedded = false,
  externalTitle,
  autoFocusTitle = false,
  onTitleAutoFocused,
  activeCommentId = null,
  onRequestInlineComment,
  onSelectComment,
  removeCommentSignal = null,
  focusCommentSignal = null,
  onInboxChanged,
  onOpenInbox,
}: Props) {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  // 「已保存」只停一会儿就退回「已同步」，否则状态条一直挂着一个常驻的确认，
  // 用户会以为那是连接状态的一部分
  const savedTimer = useRef<number | undefined>(undefined);
  const [localReady, setLocalReady] = useState(false);
  // 初值直接取缓存：点开的那一下侧栏本来就有标题，先画出来，
  // 后台请求回来再覆盖。为空才走「等请求」的老路
  const [nodeMeta, setNodeMeta] = useState<NodeMeta | null>(() => getCachedDocMeta(nodeId));
  const [titleLive, setTitleLive] = useState(() => getCachedDocMeta(nodeId)?.title ?? "");
  const titleLiveRef = useRef(titleLive);
  titleLiveRef.current = titleLive;
  const localTitleEditedRef = useRef<string | null>(null);
  const [externalTitleVersion, setExternalTitleVersion] = useState(0);
  const [markdownPasteEvent, setMarkdownPasteEvent] = useState<MarkdownPasteEvent | null>(null);
  const onMarkdownPasteRef = useRef<(ev: MarkdownPasteEvent) => void>(() => {});
  onMarkdownPasteRef.current = (ev: MarkdownPasteEvent) => {
    setMarkdownPasteEvent(ev);
  };
  useEffect(() => {
    setMarkdownPasteEvent(null);
  }, [nodeId]);
  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const effectiveProps = nodeProps ?? nodeMeta?.props;
  const pageIcon = useMemo(() => readPageIcon(effectiveProps), [effectiveProps]);
  const pageCover = useMemo(() => readPageCover(effectiveProps), [effectiveProps]);
  // 页面级排版配置：优先使用外层受控值（即时响应菜单点击），缺省时回退 nodeMeta.props
  const effectiveStyle = useMemo<PageStyle>(
    () => pageStyle ?? readPageStyle(effectiveProps),
    [pageStyle, effectiveProps],
  );
  const handleUpdateProps = useCallback(
    (patch: Record<string, unknown>) => {
      if (onUpdateProps) {
        void onUpdateProps(patch);
        return;
      }
      const prev = nodeMetaRef.current?.props ?? {};
      const next: Record<string, unknown> = { ...prev };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      setNodeMeta((cur) => (cur ? { ...cur, props: next } : cur));
      void callOp<{ node: NodeMeta }>("node.updateProps", { nodeId, props: patch }, token)
        .then((res) => {
          setNodeMeta((cur) => (cur ? { ...cur, props: res.node.props, updatedAt: res.node.updatedAt } : res.node));
          putCachedDocMeta(res.node);
          onMetaLoadedRef.current?.(res.node);
        })
        .catch(() => {
          setNodeMeta((cur) => (cur ? { ...cur, props: prev } : cur));
        });
    },
    [nodeId, token, onUpdateProps],
  );
  // 服务端按角色下发的只读权限（viewer/commenter 建立只读协作流时由 Hocuspocus 通知）
  const [serverReadOnly, setServerReadOnly] = useState(false);
  useEffect(() => {
    setServerReadOnly(false);
  }, [nodeId]);
  const isLocked = Boolean(effectiveStyle.locked || readOnly || serverReadOnly);
  const readOnlyRef = useRef(isLocked);
  readOnlyRef.current = isLocked;
  const onWordCountChangeRef = useRef(onWordCountChange);
  onWordCountChangeRef.current = onWordCountChange;
  const onMetaLoadedRef = useRef(onMetaLoaded);
  onMetaLoadedRef.current = onMetaLoaded;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onSelectCommentRef = useRef(onSelectComment);
  onSelectCommentRef.current = onSelectComment;
  const onRequestInlineCommentRef = useRef(onRequestInlineComment);
  onRequestInlineCommentRef.current = onRequestInlineComment;
  // 文档打不开的原因（服务端拒绝或读取失败）。为空时不显示错误面板
  const [loadError, setLoadError] = useState<string | null>(null);
  // 文档内异步操作失败提示（建页、上传等），自动消失且不遮挡已打开的正文
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const actionNoticeTimerRef = useRef<number | undefined>(undefined);
  const showActionNotice = useCallback((msg: string) => {
    setActionNotice(msg);
    window.clearTimeout(actionNoticeTimerRef.current);
    actionNoticeTimerRef.current = window.setTimeout(() => setActionNotice(null), 4500);
  }, []);
  useEffect(() => () => { window.clearTimeout(actionNoticeTimerRef.current); }, []);
  // 作者痕迹要知道「谁是我、谁是 Agent」。取不到时 selfId 为空，插件不画任何标记。
  // 编辑器只建一次，插件经 ref 读取最新值；取到后发一个 meta 事务让它重算
  // token ref：让 mentionSuggestion 的 items() 始终读最新 token，
  // 不需要在 token 变化时重建 editor 实例
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);

  // mention suggestion 在 editor 生命周期内只创建一次；getter 保证 token 与当前文档 ID 活性
  const nodeIdRef = useRef(nodeId);
  useEffect(() => { nodeIdRef.current = nodeId; }, [nodeId]);
  const mentionSuggestion = useRef(
    createMentionSuggestion(() => tokenRef.current, () => nodeIdRef.current),
  ).current;

  const effectiveOpenNode = onNavigateNode ?? onOpenNode;
  const onOpenNodeRef = useRef(effectiveOpenNode);
  useEffect(() => { onOpenNodeRef.current = effectiveOpenNode; }, [effectiveOpenNode]);
  const onNodesChangedRef = useRef(onNodesChanged);
  useEffect(() => { onNodesChangedRef.current = onNodesChanged; }, [onNodesChanged]);
  const nodeMetaRef = useRef(nodeMeta);
  useEffect(() => { nodeMetaRef.current = nodeMeta; }, [nodeMeta]);
  const inFlightUncreatedRef = useRef<Set<string>>(new Set());

  const openInternalHref = useCallback((href: string, activeView?: EditorView | null): boolean => {
    // 1. 点击虚线「未创建页面」链接：立即在当前空间创建该文档、把本文中的待建链接原地兑现为真实双链并打开
    const uncreatedTitle = uncreatedRefTitle(href);
    if (uncreatedTitle) {
      const dedupeKey = uncreatedTitle.toLowerCase();
      if (inFlightUncreatedRef.current.has(dedupeKey)) return true;
      inFlightUncreatedRef.current.add(dedupeKey);
      const curSpace = nodeMetaRef.current?.spaceId;
      void callOp<{ node: { id: string; title: string } }>(
        "node.create",
        {
          ...(curSpace ? { spaceId: curSpace } : {}),
          type: "doc",
          title: uncreatedTitle,
        },
        tokenRef.current,
      )
        .then((created) => {
          const linkType = activeView?.state.schema.marks["link"];
          if (activeView && linkType && !activeView.isDestroyed) {
            const tr = activeView.state.tr;
            let mutated = false;
            const nextHref = nodeRefHref(created.node.id);
            activeView.state.doc.descendants((n, pos) => {
              if (!n.isText) return true;
              for (const m of n.marks) {
                if (m.type === linkType && m.attrs["href"] === href) {
                  tr.removeMark(pos, pos + n.nodeSize, linkType);
                  tr.addMark(pos, pos + n.nodeSize, linkType.create({ ...m.attrs, href: nextHref }));
                  mutated = true;
                }
              }
              return true;
            });
            if (mutated) activeView.dispatch(tr);
          }
          onNodesChangedRef.current?.();
          // 留出 220ms 让协作增量发往服务端后再切换视图
          window.setTimeout(() => {
            onOpenNodeRef.current?.(created.node.id);
          }, 220);
        })
        .catch((err) => {
          showActionNotice(
            `创建「${uncreatedTitle}」失败：${err instanceof Error ? err.message : "请稍后重试"}`,
          );
        })
        .finally(() => {
          inFlightUncreatedRef.current.delete(dedupeKey);
        });
      return true;
    }

    // 2. 点击页面引用或块级引用（/p/<nodeId> 或 /p/<nodeId>#<blockId>）
    const parsed = nodeRefBlockTarget(href);
    if (!parsed) return false;
    if (parsed.nodeId === nodeIdRef.current) {
      if (parsed.blockId) {
        scrollToAndFlashBlock(bodyRef.current, parsed.blockId);
      }
      return true;
    }
    if (parsed.blockId) {
      setPendingBlockFocus(parsed.nodeId, parsed.blockId);
    }
    onOpenNodeRef.current?.(parsed.nodeId);
    return true;
  }, []);
  const traceRef = useRef<AuthorTraceOptions>({ selfId: "", agentIds: new Set() });
  const [traceVersion, setTraceVersion] = useState(0);
  // 边注要显示「谁写的」，所以除 id 之外还要名字；先存下来，取不到名字时退回 id 尾号
  const [authors, setAuthors] = useState<ReadonlyMap<string, GutterAuthor>>(new Map());
  const authorsRef = useRef(authors);
  authorsRef.current = authors;
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;
  // 文档内实时 Agent 活动流、待审行内提案、5 秒一键撤销条
  const [docAgents, setDocAgents] = useState<PresenceEntry[]>([]);
  const [openProposals, setOpenProposals] = useState<DocProposalItem[]>([]);
  const [proposalVersion, setProposalVersion] = useState(0);
  const [showInlineSuggestions, setShowInlineSuggestions] = useState(true);
  const [agentUndoBanner, setAgentUndoBanner] = useState<AgentUndoBanner | null>(null);
  const clearMcpAgentRef = useRef<((principalId: string) => void) | null>(null);
  useEffect(() => {
    setDocAgents([]);
    setOpenProposals([]);
    setAgentUndoBanner(null);
    setShowInlineSuggestions(true);
  }, [nodeId]);
  // 页面选择器、块选择器、图片插入浮层与链接数据库选择器；null 表示关闭
  const [picker, setPicker] = useState<{ from: number; to: number } | null>(null);
  const [blockPicker, setBlockPicker] = useState<BlockPickerRequest | null>(null);
  const [imagePicker, setImagePicker] = useState<ImagePickerRequest | null>(null);
  const [linkedDbPicker, setLinkedDbPicker] = useState<InlineDbRangeRequest | null>(null);
  const flashedHashRef = useRef<string>("");
  // 正文变更版号（用于边注对齐）与落库确认版号（用于反向链接/未创建页出边刷新）
  const [docVersion, setDocVersion] = useState(0);
  const [persistedVersion, setPersistedVersion] = useState(0);
  // 行内链接对话框（BubbleToolbar 里的链接按钮或 ⌘K 有文字选区时打开）
  const [showLinkDialog, setShowLinkDialog] = useState(false);

  useEffect(() => {
    Promise.all([
      getPrincipalId(token),
      callOp<{
        principals: {
          id: string;
          kind: string;
          handle: string;
          displayName: string;
        }[];
      }>("principal.list", {}, token),
    ])
      .then(([selfId, data]) => {
        traceRef.current = {
          selfId,
          agentIds: new Set(data.principals.filter((p) => p.kind === "agent").map((p) => p.id)),
        };
        setAuthors(
          new Map(
            data.principals.map((p) => [
              p.id,
              { name: p.displayName || p.handle || "", agent: p.kind === "agent" } satisfies GutterAuthor,
            ]),
          ),
        );
        setTraceVersion((v) => v + 1);
      })
      .catch(() => {});
  }, [token]);

  // 拉节点元信息（标题）
  useEffect(() => {
    let cancelled = false;
    localTitleEditedRef.current = null;
    // 不要先清空：缓存里有标题时清空会闪一下空白。
    // 只有切到一篇完全没缓存过的文档时，nodeMeta 本来就是 null
    const cached = getCachedDocMeta(nodeId);
    if (cached) {
      setNodeMeta(cached);
      setTitleLive(cached.title);
    }
    setLoadError(null);
    callOp<{ node: NodeMeta }>("node.get", { nodeId, includeDoc: false }, token)
      .then((data) => {
        if (cancelled) return;
        const merged =
          localTitleEditedRef.current === nodeId
            ? { ...data.node, title: titleLiveRef.current }
            : data.node;
        setNodeMeta(merged);
        setTitleLive(merged.title);
        putCachedDocMeta(merged);
        onMetaLoadedRef.current?.(merged);
      })
      .catch((e) => {
        if (cancelled) return;
        // 缓存里有标题就继续用；否则报错
        if (!cached) setNodeMeta(null);
        setLoadError(`无法读取文档信息：${e instanceof Error ? e.message : String(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeId, token]);

  const [ydoc] = useState(() => new Y.Doc());
  const providerRef = useRef<HocuspocusProvider | null>(null);
  // 本地镜像也是「外部来源」：它把上次的增量灌进 Y.Doc 时 origin 是 persistence 实例，
  // 那不是用户的改动，不能被当成「保存中」
  const mirrorRef = useRef<LocalMirror | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  // 本地镜像：先打开 IndexedDB 副本，再建协作连接。
  // 顺序不能反 —— 远端状态若先到，本地残留的旧增量会在之后合并进来，
  // 表现为「刚打开文档时内容闪回旧版本」。
  useEffect(() => {
    let cancelled = false;
    let mirror: LocalMirror | null = null;
    setLocalReady(false);

    getPrincipalId(token)
      .then(async (principalId) => {
        if (cancelled) return;
        mirror = openLocalMirror(principalId, nodeId, ydoc);
        mirrorRef.current = mirror;
        await mirror.whenSynced;
        if (!cancelled) setLocalReady(true);
      })
      .catch(() => {
        // 取不到主体时不阻塞编辑：本地镜像只是增强，不是前提
        if (!cancelled) setLocalReady(true);
      });

    return () => {
      cancelled = true;
      mirrorRef.current = null;
      mirror?.destroy();
    };
  }, [nodeId, token, ydoc]);

  useEffect(() => {
    if (!localReady) return;
    let disposed = false;
    const wsUrl = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/collab`;
    const mcpAgents = new Map<string, PresenceEntry & { expiresAt: number }>();
    let emitPresenceFn: (() => void) | null = null;

    const refreshExternalMeta = (editorId?: string) => {
      const fromSelf = Boolean(editorId && editorId === traceRef.current.selfId);
      callOp<{ node: NodeMeta }>("node.get", { nodeId, includeDoc: false }, token)
        .then((data) => {
          if (disposed) return;
          const keepLocalTitle = fromSelf && localTitleEditedRef.current === nodeId;
          const merged = keepLocalTitle
            ? { ...data.node, title: titleLiveRef.current }
            : data.node;
          if (!keepLocalTitle && data.node.title !== titleLiveRef.current) {
            localTitleEditedRef.current = null;
            setTitleLive(data.node.title);
            setExternalTitleVersion((v) => v + 1);
          }
          setNodeMeta(merged);
          putCachedDocMeta(merged);
          onMetaLoadedRef.current?.(merged);
        })
        .catch(() => {});
    };

    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: nodeId,
      document: ydoc,
      token,
      onAuthenticated({ scope }) {
        setServerReadOnly(scope === "readonly");
      },
      onConnect() {
        setStatus("connected");
        // 连上后把自己的信息写入 awareness，让同文档的其他连接看到
        getPrincipalSelf(token)
          .then((self) => {
            provider.setAwarenessField("principalId", self.id);
            provider.setAwarenessField("kind", self.kind);
            provider.setAwarenessField("displayName", self.displayName);
            provider.setAwarenessField("activity", "viewing");
          })
          .catch(() => {});
        // 首次连接时同步一次当前文档的活跃 Agent 状态，避免打开文档前刚启动的任务错过首条广播
        fetch(`/api/presence?nodeId=${encodeURIComponent(nodeId)}`, {
          credentials: "include",
          headers: authHeaders(token),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { entries?: Array<PresenceEntry & { expiresAt?: number }> } | null) => {
            if (disposed || !Array.isArray(d?.entries)) return;
            let touched = false;
            for (const entry of d.entries) {
              if (entry.kind !== "agent" || !entry.principalId) continue;
              mcpAgents.set(entry.principalId, {
                principalId: entry.principalId,
                kind: "agent",
                displayName: entry.displayName,
                activity: entry.activity === "editing" ? "editing" : "viewing",
                nodeId: entry.nodeId ?? nodeId,
                op: entry.op,
                summary: entry.summary,
                sessionId: entry.sessionId ?? null,
                steps: Array.isArray(entry.steps) ? entry.steps : undefined,
                expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : Date.now() + 15_000,
              });
              touched = true;
            }
            if (touched) emitPresenceFn?.();
          })
          .catch(() => {});
      },
      // 服务端投影进库或 MCP Agent 读写时回一条 stateless 消息
      onStateless({ payload }: { payload: string }) {
        let msg: {
          type?: string;
          principalId?: string;
          editorId?: string;
          editorKind?: "human" | "agent" | "service";
          editorName?: string;
          changeId?: string;
          sessionId?: string | null;
          touchedBlocks?: number;
          rationale?: string | null;
          entry?: {
            principalId?: string;
            displayName?: string;
            activity?: string;
            nodeId?: string | null;
            op?: string;
            summary?: string;
            sessionId?: string | null;
            steps?: Array<{ op: string; summary: string; at: string }>;
            expiresAt?: number;
          };
        };
        try { msg = JSON.parse(payload); } catch { return; }
        if (msg.type === "agent-presence" && msg.entry?.principalId && msg.entry.displayName) {
          mcpAgents.set(msg.entry.principalId, {
            principalId: msg.entry.principalId,
            kind: "agent",
            displayName: msg.entry.displayName,
            activity: msg.entry.activity === "editing" ? "editing" : "viewing",
            nodeId: msg.entry.nodeId ?? nodeId,
            op: msg.entry.op,
            summary: msg.entry.summary,
            sessionId: msg.entry.sessionId ?? null,
            steps: Array.isArray(msg.entry.steps) ? msg.entry.steps : undefined,
            expiresAt: typeof msg.entry.expiresAt === "number" ? msg.entry.expiresAt : Date.now() + 15_000,
          });
          emitPresenceFn?.();
          return;
        }
        if (msg.type === "agent-presence-cleared" && msg.principalId) {
          mcpAgents.delete(msg.principalId);
          emitPresenceFn?.();
          return;
        }
        if (msg.type === "proposal-updated") {
          setProposalVersion((v) => v + 1);
          return;
        }
        if (msg.type === "external-doc-updated") {
          setTraceVersion((v) => v + 1);
          setPersistedVersion((v) => v + 1);
          refreshExternalMeta(msg.editorId);
          if (
            !embeddedRef.current &&
            msg.editorKind === "agent" &&
            msg.editorId &&
            msg.editorId !== traceRef.current.selfId &&
            (msg.changeId || msg.sessionId)
          ) {
            const fallbackName = authorsRef.current.get(msg.editorId)?.name || "Agent";
            setAgentUndoBanner({
              editorName: msg.editorName || fallbackName,
              editorId: msg.editorId,
              changeId: msg.changeId ?? null,
              sessionId: msg.sessionId ?? null,
              touchedBlocks: typeof msg.touchedBlocks === "number" ? msg.touchedBlocks : 0,
              rationale: msg.rationale ?? null,
              seq: Date.now(),
            });
          }
          return;
        }
        if (msg.type === "external-meta-updated") {
          refreshExternalMeta(msg.editorId);
          return;
        }
        if (msg.type !== "persisted" && msg.type !== "persist-failed") return;
        setSaveState(msg.type === "persisted" ? "saved" : "failed");
        if (msg.type === "persisted") {
          setPersistedVersion((v) => v + 1);
        }
        window.clearTimeout(savedTimer.current);
        // 失败留在状态条上更久，随后回落到 idle（避免永久卡在“同步失败，重试中”）
        savedTimer.current = window.setTimeout(
          () => setSaveState((cur) => (cur === "saving" ? "saving" : "idle")),
          msg.type === "persisted" ? 2000 : 6000,
        );
      },
      onDisconnect() { setStatus("error"); },
      onStatus({ status: s }) {
        if (s === "connected") setStatus("connected");
        else if (s === "disconnected") setStatus("error");
      },
      // 服务端拒绝打开（无权限、文档不存在、内容无法还原）时，reason 是给用户看的中文说明。
      // 不处理的话编辑器只是一片空白，用户不知道发生了什么
      onAuthenticationFailed({ reason }) {
        setLoadError(reason && reason !== "permission-denied" ? reason : "没有权限打开这篇文档");
        setStatus("error");
      },
    });
    providerRef.current = provider;

    // 把 awareness + MCP 实时广播合并成 PresenceEntry[]，去重后再回调给外层避免无意义重渲染
    const awareness = provider.awareness;
    let lastPresenceSig = "";
    const emitPresence = () => {
      const byId = new Map<string, PresenceEntry>();
      if (awareness) {
        const states = awareness.getStates();
        for (const state of states.values()) {
          const principalId = state["principalId"];
          const kind = state["kind"];
          const displayName = state["displayName"];
          const activity = state["activity"];
          if (typeof principalId === "string" && typeof displayName === "string") {
            byId.set(principalId, {
              principalId,
              kind: kind === "agent" || kind === "service" || kind === "human" ? kind : "human",
              displayName,
              activity: activity === "editing" ? "editing" : "viewing",
            });
          }
        }
      }
      const now = Date.now();
      for (const [id, entry] of mcpAgents.entries()) {
        if (entry.expiresAt <= now) {
          mcpAgents.delete(id);
          continue;
        }
        const prev = byId.get(id);
        if (!prev || entry.activity === "editing" || entry.summary) {
          byId.set(id, {
            principalId: entry.principalId,
            kind: "agent",
            displayName: entry.displayName,
            activity: entry.activity,
            nodeId: entry.nodeId,
            op: entry.op,
            summary: entry.summary,
            sessionId: entry.sessionId,
            steps: entry.steps,
          });
        }
      }
      const list = [...byId.values()];
      const sig = list
        .map((p) => `${p.principalId}:${p.kind}:${p.displayName}:${p.activity}:${p.op ?? ""}:${p.summary ?? ""}:${p.steps?.length ?? 0}`)
        .sort()
        .join("|");
      if (sig === lastPresenceSig) return;
      lastPresenceSig = sig;
      setDocAgents(list.filter((p) => p.kind === "agent"));
      onPresenceChange?.(list);
    };
    emitPresenceFn = emitPresence;
    clearMcpAgentRef.current = (principalId: string) => {
      mcpAgents.delete(principalId);
      emitPresence();
    };
    if (awareness) awareness.on("change", emitPresence);
    const sweepTimer = window.setInterval(() => {
      if (mcpAgents.size > 0) emitPresence();
    }, 3000);

    // 本地事务发生时把 activity 升级为 editing；只读模式下不上报 editing
    let editingTimer: number | null = null;
    const markEditing = () => {
      if (readOnlyRef.current) return;
      provider.setAwarenessField("activity", "editing");
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      editingTimer = window.setTimeout(() => {
        provider.setAwarenessField("activity", "viewing");
        editingTimer = null;
      }, 2000);
    };
    ydoc.on("update", markEditing);

    return () => {
      disposed = true;
      clearMcpAgentRef.current = null;
      window.clearInterval(sweepTimer);
      if (awareness) awareness.off("change", emitPresence);
      ydoc.off("update", markEditing);
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      provider.destroy();
    };
  }, [nodeId, token, ydoc, localReady, onPresenceChange]);

  const extensions = useMemo(
    () => [
      ...synoExtensions({
        collaborative: true,
        clipboard: {
          onMarkdownPaste: (ev) => onMarkdownPasteRef.current(ev),
        },
      }).map((ext) => {
        // 外层容器仅透传块身份与作者属性，避免与内部 NodeViewWrapper 重复挂 data-type / data-tone 等属性
        const blockViewAttrs = ({ HTMLAttributes }: { HTMLAttributes: Record<string, unknown> }) => {
          const out: Record<string, string> = {};
          for (const key of ["data-block-id", "data-author", "data-last-edit"]) {
            const v = HTMLAttributes[key];
            if (v !== undefined && v !== null) out[key] = String(v);
          }
          return out;
        };
        if (ext.name === "starterKit") {
          // 统一复用 @syno/editor 的 StarterKit 配置（协作态禁用本地 UndoRedo，
          // Link 仅对显式协议/www. 自动建链，Bold/Italic/Strike 由去 pasteRule 版本接管），
          // 避免重复注册扩展触发 Duplicate extension names 警告
          return StarterKit.configure(synoStarterKitOptions({ collaborative: true }));
        }
        if (ext.name === "callout") {
          return Callout.extend({
            addNodeView() {
              return ReactNodeViewRenderer(CalloutView, { as: "div", attrs: blockViewAttrs });
            },
          });
        }
        if (ext.name === "codeBlock") {
          return CodeBlock.extend({
            addProseMirrorPlugins() {
              // Tiptap extend() 会复制父类的 addProseMirrorPlugins 导致重复挂 synoLowlight$，
              // 这里显式委托给 this.parent() 确保 keyed plugin 只注册一次
              return this.parent?.() ?? [];
            },
            addNodeView() {
              return ReactNodeViewRenderer(CodeBlockView, { as: "div", attrs: blockViewAttrs });
            },
          }).configure({ lowlight, defaultLanguage: null });
        }
        if (ext.name === "image") {
          return SynoImage.extend({
            addNodeView() {
              return ReactNodeViewRenderer(ImageBlockView, { as: "div", attrs: blockViewAttrs });
            },
          });
        }
        if (ext.name === "embedBlock") {
          return EmbedBlock.extend({
            addNodeView() {
              return ReactNodeViewRenderer(EmbedBlockView, { as: "div", attrs: blockViewAttrs });
            },
          });
        }
        if (ext.name === "toc") {
          return TocBlock.extend({
            addNodeView() {
              return ReactNodeViewRenderer(TocBlockView, { as: "div", attrs: blockViewAttrs });
            },
          });
        }
        if (ext.name === "inlineDatabase") {
          return InlineDatabase.extend({
            addNodeView() {
              return ReactNodeViewRenderer(InlineDatabaseView, {
                as: "div",
                attrs: blockViewAttrs,
                stopEvent: ({ event }) => {
                  const t = event.target as HTMLElement | null;
                  return Boolean(t?.closest('[data-inline-db-interactive="true"]'));
                },
                ignoreMutation: () => true,
              });
            },
          });
        }
        const stopInteractiveBlockEvent = ({ event }: { event: Event }) => {
          const t = event.target as HTMLElement | null;
          return Boolean(t?.closest('[data-block-interactive="true"]'));
        };
        if (ext.name === "mathBlock") {
          return MathBlock.extend({
            addNodeView() {
              return ReactNodeViewRenderer(MathBlockView, {
                as: "div",
                attrs: blockViewAttrs,
                stopEvent: stopInteractiveBlockEvent,
                ignoreMutation: () => true,
              });
            },
          });
        }
        if (ext.name === "inlineMath") {
          return InlineMath.extend({
            addNodeView() {
              return ReactNodeViewRenderer(InlineMathView, {
                as: "span",
                stopEvent: stopInteractiveBlockEvent,
                ignoreMutation: () => true,
              });
            },
          });
        }
        if (ext.name === "bookmark") {
          return Bookmark.extend({
            addNodeView() {
              return ReactNodeViewRenderer(BookmarkBlockView, {
                as: "div",
                attrs: blockViewAttrs,
                stopEvent: stopInteractiveBlockEvent,
                ignoreMutation: () => true,
              });
            },
          });
        }
        if (ext.name === "fileBlock") {
          return FileBlock.extend({
            addNodeView() {
              return ReactNodeViewRenderer(FileBlockView, {
                as: "div",
                attrs: blockViewAttrs,
                stopEvent: stopInteractiveBlockEvent,
                ignoreMutation: () => true,
              });
            },
          });
        }
        if (ext.name === "subpage") {
          return Subpage.extend({
            addNodeView() {
              return ReactNodeViewRenderer(SubpageBlockView, {
                as: "div",
                attrs: blockViewAttrs,
                stopEvent: stopInteractiveBlockEvent,
                ignoreMutation: () => true,
              });
            },
          });
        }
        // @ 提及：复用统一 schema 里的 `mention` 节点契约，在前端挂载 suggestion 弹出搜索
        if (ext.name === "mention") {
          return Mention.configure({
            suggestion: mentionSuggestion,
            renderHTML({ node }) {
              return [
                "span",
                {
                  class: "mention",
                  "data-type": "mention",
                  "data-id": node.attrs.id,
                  "data-label": node.attrs.label || "未命名页面",
                },
                // label 缺失（旧数据 / 无标题页）时不要拼出「@null」
                "@" + (node.attrs.label || "未命名页面"),
              ];
            },
          });
        }
        return ext;
      }),
      AuthorTrace.configure({ source: () => traceRef.current }),
      // 编辑戳：把「这块是谁最后改的」写进块属性，痕迹层与落库都依赖它
      EditStamp.configure({ selfId: () => traceRef.current.selfId }),
      collaborationField(ydoc),
      SlashMenu,
      NodeLink,
      InlinePlaceholder,
      // 顺序有意义：BlockSelection 在前，有块选区时优先接管方向键与 ⌥↑/↓
      BlockSelection,
      BlockShortcut,
    ],
    [ydoc, mentionSuggestion],
  );

  const editor = useEditor({
    // 默认值会在渲染阶段就 new 出 editor 并挂一个游离 div，同时起一个 1ms 的
    // 定时器：若此时组件还没提交完就销毁它。按需加载下 chunk 解析把这段时间
    // 拉长，定时器先跑，view 被置空，随后挂载的 BlockHandle 读 editor.view
    // 就抛错并卸载整棵树。改成挂载后再创建，实例从出生起就是活的
    immediatelyRender: false,
    extensions,
    editorProps: {
      attributes: { class: "tiptap", spellcheck: "false" },
      handleClick(view, _pos, event) {
        // 0. 点击行内评论高亮锚点：聚焦并展开评论抽屉对应线程，同时阻止重叠链接把当前页跳走
        const commentEl = (event.target as HTMLElement | null)?.closest("[data-comment-id]") as HTMLElement | null;
        const commentId = commentEl?.getAttribute("data-comment-id")?.trim();
        if (commentId && onSelectCommentRef.current) {
          onSelectCommentRef.current(commentId);
          return false;
        }

        // 拖选文字时不误触跳转，保留划选编辑与复制能力
        const domSel = window.getSelection();
        if (domSel && !domSel.isCollapsed) return false;

        // 1. 点击 @页面提及：直接打开目标页面
        const mentionEl = (event.target as HTMLElement | null)?.closest(".mention[data-id]") as HTMLElement | null;
        const mentionId = mentionEl?.getAttribute("data-id")?.trim();
        if (mentionId) {
          event.preventDefault();
          onOpenNodeRef.current?.(mentionId);
          return true;
        }

        const anchor = (event.target as HTMLElement | null)?.closest("a");
        const href = anchor?.getAttribute("href");
        if (!href) return false;

        if (openInternalHref(href, view)) {
          event.preventDefault();
          return true;
        }

        // 阅读态或按住 ⌘/Ctrl 点击外链直接在新标签打开，不把当前文档顶掉
        if ((readOnlyRef.current || event.metaKey || event.ctrlKey) && /^https?:\/\//i.test(href)) {
          event.preventDefault();
          window.open(href, "_blank", "noopener,noreferrer");
          return true;
        }
        return false;
      },
      handleKeyDown(_view, event) {
        // ⌘K 有文字选区时打开行内链接对话框，无选区时让 Shell 的全局 ⌘K 接管
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
          const sel = _view.state.selection;
          if (!sel.empty) {
            event.preventDefault();
            event.stopPropagation();
            setShowLinkDialog(true);
            return true;
          }
        }
        return false;
      },
      handlePaste(view, event) {
        if (readOnlyRef.current) return false;
        const files = Array.from(event.clipboardData?.files ?? []).filter((f) =>
          f.type.startsWith("image/"),
        );
        if (files.length === 0) return false;
        event.preventDefault();
        const insertAt = view.state.selection.from;
        void (async () => {
          let cursor = insertAt;
          for (const file of files) {
            try {
              const uploaded = await uploadImageFile(file, tokenRef.current);
              if (view.isDestroyed) return;
              const imgType = view.state.schema.nodes["image"];
              if (!imgType) return;
              const node = imgType.create({
                src: uploaded.url,
                alt: uploaded.name,
                align: "center",
              });
              const pos = Math.min(cursor, view.state.doc.content.size);
              const tr = view.state.tr.insert(pos, node);
              view.dispatch(tr);
              cursor = pos + node.nodeSize;
            } catch {
              // 静默忽略单张失败，避免阻断其他粘贴项
            }
          }
        })();
        return true;
      },
      handleDrop(view, event, _slice, moved) {
        if (moved || readOnlyRef.current) return false;
        const files = Array.from(event.dataTransfer?.files ?? []).filter((f) =>
          f.type.startsWith("image/"),
        );
        if (files.length === 0) return false;
        event.preventDefault();
        const coords = view.posAtCoords({ left: event.clientX, top: event.clientY });
        const dropPos = coords?.pos ?? view.state.selection.from;
        void (async () => {
          let cursor = dropPos;
          for (const file of files) {
            try {
              const uploaded = await uploadImageFile(file, tokenRef.current);
              if (view.isDestroyed) return;
              const imgType = view.state.schema.nodes["image"];
              if (!imgType) return;
              const node = imgType.create({
                src: uploaded.url,
                alt: uploaded.name,
                align: "center",
              });
              const pos = Math.min(cursor, view.state.doc.content.size);
              const tr = view.state.tr.insert(pos, node);
              view.dispatch(tr);
              cursor = pos + node.nodeSize;
            } catch {
              // 单张拖拽上传失败不影响编辑器状态
            }
          }
        })();
        return true;
      },
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed || traceVersion === 0) return;
    editor.view.dispatch(editor.state.tr.setMeta(AuthorTraceKey, true).setMeta("addToHistory", false));
  }, [editor, traceVersion]);

  // `[[` 或斜杠菜单打开页面选择器；`((` 或斜杠菜单打开块选择器；`/image` 打开图片插入浮层
  useEffect(() => {
    if (!editor) return;
    const onPage = (r: PagePickerRequest) => {
      setBlockPicker(null);
      setImagePicker(null);
      setPicker(r);
    };
    const onBlock = (r: BlockPickerRequest) => {
      setPicker(null);
      setImagePicker(null);
      setBlockPicker(r);
    };
    const onImage = (r: ImagePickerRequest) => {
      if (readOnlyRef.current) return;
      setPicker(null);
      setBlockPicker(null);
      setLinkedDbPicker(null);
      setImagePicker(r);
    };
    const onCreateInlineDb = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      setPicker(null);
      setBlockPicker(null);
      setImagePicker(null);
      setLinkedDbPicker(null);
      void (async () => {
        try {
          const { INLINE_DATABASE_DEFAULT_FIELDS } = await import("./collection/defaultSchema.ts");
          const created = await callOp<{ node: { id: string; title: string } }>(
            "node.create",
            {
              parentId: nodeIdRef.current,
              type: "collection",
              title: "未命名数据库",
              props: { schema: { fields: INLINE_DATABASE_DEFAULT_FIELDS } },
            },
            tokenRef.current,
          );
          if (editor.isDestroyed) return;
          const pos = Math.max(0, Math.min(r.from, editor.state.doc.content.size));
          editor
            .chain()
            .focus()
            .setTextSelection(pos)
            .insertInlineDatabase({
              collectionId: created.node.id,
              viewType: "table",
              linked: false,
            })
            .run();
          onNodesChangedRef.current?.();
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : "创建内联数据库失败");
        }
      })();
    };
    const onLinkedDb = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      setPicker(null);
      setBlockPicker(null);
      setImagePicker(null);
      setLinkedDbPicker(r);
    };
    const onCreateSubpage = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      setPicker(null);
      setBlockPicker(null);
      setImagePicker(null);
      setLinkedDbPicker(null);
      void (async () => {
        try {
          const created = await callOp<{ node: { id: string; title: string } }>(
            "node.create",
            {
              parentId: nodeIdRef.current,
              type: "doc",
              title: "未命名子页面",
            },
            tokenRef.current,
          );
          if (editor.isDestroyed) return;
          const pos = Math.max(0, Math.min(r.from, editor.state.doc.content.size));
          editor
            .chain()
            .focus()
            .setTextSelection(pos)
            .insertSubpage({
              nodeId: created.node.id,
              title: created.node.title,
              icon: "",
            })
            .run();
          onNodesChangedRef.current?.();
        } catch (err) {
          setLoadError(err instanceof Error ? err.message : "创建子页面失败");
        }
      })();
    };
    editor.on(PAGE_PICKER_EVENT, onPage);
    editor.on(BLOCK_PICKER_EVENT, onBlock);
    editor.on(IMAGE_PICKER_EVENT, onImage);
    editor.on(INLINE_DB_CREATE_EVENT, onCreateInlineDb);
    editor.on(LINKED_DB_PICKER_EVENT, onLinkedDb);
    editor.on(SUBPAGE_CREATE_EVENT, onCreateSubpage);
    return () => {
      editor.off(PAGE_PICKER_EVENT, onPage);
      editor.off(BLOCK_PICKER_EVENT, onBlock);
      editor.off(IMAGE_PICKER_EVENT, onImage);
      editor.off(INLINE_DB_CREATE_EVENT, onCreateInlineDb);
      editor.off(LINKED_DB_PICKER_EVENT, onLinkedDb);
      editor.off(SUBPAGE_CREATE_EVENT, onCreateSubpage);
    };
  }, [editor]);

  // 维护内联数据库块的运行时上下文（按 editor 实例隔离，支持主文档与 RecordPeek 并存）
  useEffect(() => {
    if (!editor) return;
    updateInlineDbContext(editor, {
      token,
      spaceId: nodeMeta?.spaceId ?? null,
      onNavigateNode: (targetId) => onOpenNodeRef.current?.(targetId),
      onNodesChanged: () => onNodesChangedRef.current?.(),
    });
    return () => {
      clearInlineDbContext(editor);
    };
  }, [editor, token, nodeMeta?.spaceId]);

  // 同步图片块运行时鉴权 token（供 /api/files/* 受保护图片拉取）
  useEffect(() => {
    updateImageRuntimeContext({ token });
  }, [token]);

  // 维护同步嵌入块的运行期上下文（token + 跨文档定位回调 + 版本号）
  useEffect(() => {
    updateEmbedRuntimeContext({
      token,
      version: docVersion,
      onJump: (targetNodeId, targetBlockId) => {
        if (targetNodeId === nodeIdRef.current) {
          if (targetBlockId) scrollToAndFlashBlock(bodyRef.current, targetBlockId);
          return;
        }
        if (targetBlockId) setPendingBlockFocus(targetNodeId, targetBlockId);
        onOpenNodeRef.current?.(targetNodeId);
      },
    });
  }, [token, docVersion]);

  useEffect(() => {
    if (saveState === "saved") {
      invalidateNodePreviewCache(nodeId);
      onSavedRef.current?.();
    }
  }, [saveState, nodeId]);

  // 跨文档点击块引用跳转过来后，等待协作内容挂载出对应 data-block-id 并平滑滚动高亮
  useEffect(() => {
    const targetBlock = consumePendingBlockFocus(nodeId);
    if (!targetBlock) return;
    if (scrollToAndFlashBlock(bodyRef.current, targetBlock)) return;
    let tries = 0;
    const timer = window.setInterval(() => {
      tries++;
      if (scrollToAndFlashBlock(bodyRef.current, targetBlock) || tries >= 20) {
        window.clearInterval(timer);
      }
    }, 120);
    return () => window.clearInterval(timer);
  }, [nodeId, docVersion]);

  // 支持 URL 锚点 #block-<blockId> 打开或 hashchange 时自动滚动并闪烁高亮目标块
  useEffect(() => {
    const parseHashBlockId = (): string | null => {
      const raw = window.location.hash;
      const m = /^#block-(.+)$/.exec(raw);
      return m?.[1] ? decodeURIComponent(m[1]) : null;
    };

    const tryFocusHash = (force = false) => {
      const targetBlock = parseHashBlockId();
      if (!targetBlock) return undefined;
      const key = `${nodeId}:${targetBlock}`;
      if (!force && flashedHashRef.current === key) return undefined;
      if (scrollToAndFlashBlock(bodyRef.current, targetBlock)) {
        flashedHashRef.current = key;
        return undefined;
      }
      let tries = 0;
      const timer = window.setInterval(() => {
        tries++;
        if (scrollToAndFlashBlock(bodyRef.current, targetBlock)) {
          flashedHashRef.current = key;
          window.clearInterval(timer);
        } else if (tries >= 20) {
          window.clearInterval(timer);
        }
      }, 120);
      return () => window.clearInterval(timer);
    };

    const cleanupInit = tryFocusHash(false);
    let cleanupChange: (() => void) | undefined;
    const onHashChange = () => {
      cleanupChange?.();
      cleanupChange = tryFocusHash(true);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      cleanupInit?.();
      cleanupChange?.();
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [nodeId, docVersion]);

  // 正文变化后防抖记一个版号（300ms），供大纲、评论锚点与反链面板刷新；
  // 首次同步到非空文档时立即触发一次，避免目录与锚点初始渲染延迟。
  useEffect(() => {
    if (!editor) return;
    let timer: number | null = null;
    let flushedInitial = false;
    const sync = () => {
      if (!flushedInitial && editor.state.doc.content.size > 2) {
        flushedInitial = true;
        if (timer !== null) {
          window.clearTimeout(timer);
          timer = null;
        }
        setDocVersion((v) => v + 1);
        return;
      }
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        setDocVersion((v) => v + 1);
      }, 300);
    };
    editor.on("update", sync);
    return () => {
      editor.off("update", sync);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [editor]);

  // 锁定态 ↔ 编辑态。setEditable 只切 contenteditable，协作绑定不动
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable === !isLocked) return;
    editor.setEditable(!isLocked);
    if (isLocked) (document.activeElement as HTMLElement | null)?.blur?.();
  }, [editor, isLocked]);

  // 字数统计（350ms 防抖 + 值变化守卫）：避免每次按键扫全文档正则并驱动外层 Shell 重渲染
  const lastWordCountRef = useRef<number | null>(null);
  useEffect(() => {
    lastWordCountRef.current = null;
  }, [nodeId]);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const timer = window.setTimeout(() => {
      if (editor.isDestroyed) return;
      const text = editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", " ");
      const cjk = (text.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []).length;
      const words = (text.replace(/[\u3400-\u9fff\uf900-\ufaff]/g, " ").match(/[A-Za-z0-9][\w'-]*/g) ?? []).length;
      const nextCount = cjk + words;
      if (nextCount !== lastWordCountRef.current) {
        lastWordCountRef.current = nextCount;
        onWordCountChangeRef.current?.(nextCount);
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [editor, docVersion]);

  const docDerived = useMemo(() => {
    void docVersion;
    void traceVersion;
    if (!editor || editor.isDestroyed) {
      return {
        headings: [] as EditorHeadingItem[],
        hasTableInDoc: false,
        blockTrustStats: { totalBlocks: 0, pendingAgentBlocks: 0, evidenceBlockCount: 0 },
      };
    }
    const headings: EditorHeadingItem[] = [];
    let headingIdx = 0;
    let hasTableInDoc = false;
    let totalBlocks = 0;
    let pendingAgentBlocks = 0;
    let evidenceBlockCount = 0;
    const { agentIds } = traceRef.current;
    const doc = editor.state.doc;

    doc.descendants((node, pos, parent) => {
      if (parent === doc && BLOCK_NODE_TYPES.has(node.type.name)) {
        totalBlocks += 1;
        const owner = inkOwner(node);
        if (owner && agentIds.has(owner) && (node.attrs[BLOCK_LAST_EDIT] as string | null) === owner) {
          pendingAgentBlocks += 1;
        }
        const prov = node.attrs[BLOCK_PROVENANCE] as ProvenanceInfo | null | undefined;
        if (prov && typeof prov === "object" && (prov.source || prov.tool || prov.rationale)) {
          evidenceBlockCount += 1;
        }
      }

      if (node.type.name === "heading") {
        const text = node.textContent.trim();
        const rawLevel = Number(node.attrs["level"] ?? 2);
        const level: 1 | 2 | 3 = rawLevel === 1 ? 1 : rawLevel === 3 ? 3 : 2;
        const blockId =
          typeof node.attrs["blockId"] === "string" && node.attrs["blockId"].trim()
            ? (node.attrs["blockId"] as string).trim()
            : null;
        if (text) {
          headings.push({
            key: blockId ?? `h-${headingIdx}-${pos}`,
            blockId,
            level,
            text,
            pos,
          });
        }
        headingIdx += 1;
        return false;
      }

      if (node.type.name === "table") {
        hasTableInDoc = true;
      }

      if (node.isText || node.type.name === "codeBlock") {
        return false;
      }
      return true;
    });

    return {
      headings,
      hasTableInDoc,
      blockTrustStats: { totalBlocks, pendingAgentBlocks, evidenceBlockCount },
    };
  }, [editor, docVersion, traceVersion]);

  const { headings, hasTableInDoc, blockTrustStats } = docDerived;

  // 拉取当前文档的待审提案，供文档内行内建议态渲染
  useEffect(() => {
    if (embedded || !nodeId) {
      setOpenProposals([]);
      return;
    }
    let cancelled = false;
    callOp<{ proposals: DocProposalItem[] }>(
      "proposal.list",
      { status: "open", nodeId, limit: 20 },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res.proposals)
          ? res.proposals.filter(
              (p) =>
                p.targetNodeId === nodeId ||
                p.changes.some((ch) => ch.targetNodeId === nodeId),
            )
          : [];
        setOpenProposals(list);
      })
      .catch(() => {
        if (!cancelled) setOpenProposals([]);
      });
    return () => {
      cancelled = true;
    };
  }, [embedded, nodeId, token, proposalVersion]);

  const inlineProposals = useMemo(
    () =>
      openProposals.filter((p) =>
        p.changes.some(
          (ch) =>
            (!ch.targetNodeId || ch.targetNodeId === nodeId) &&
            (ch.blockSuggestions?.length ?? 0) > 0,
        ),
      ),
    [openProposals, nodeId],
  );

  const handleMarkBlocksReviewed = useCallback(
    (blockIds?: string[]) => {
      if (!editor || editor.isDestroyed || readOnlyRef.current) return;
      const selfId = traceRef.current.selfId;
      if (!selfId) return;
      const targetSet = blockIds && blockIds.length > 0 ? new Set(blockIds) : null;
      const { agentIds } = traceRef.current;
      const tr = editor.state.tr;
      let changed = false;
      editor.state.doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const id = (node.attrs[BLOCK_ID] as string | null) ?? null;
        if (targetSet && (!id || !targetSet.has(id))) return false;
        const owner = inkOwner(node);
        const isPendingAgent = Boolean(
          owner && agentIds.has(owner) && (node.attrs[BLOCK_LAST_EDIT] as string | null) === owner,
        );
        const needsSelfStamp = targetSet ? (node.attrs[BLOCK_LAST_EDIT] as string | null) !== selfId : isPendingAgent;
        if (needsSelfStamp) {
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_LAST_EDIT]: selfId });
          changed = true;
        }
        return false;
      });
      if (changed) {
        editor.view.dispatch(tr);
        setTraceVersion((v) => v + 1);
      }
    },
    [editor],
  );

  const handleUpdateBlocksProvenance = useCallback(
    (blockIds: string[], next: ProvenanceInfo | null) => {
      if (!editor || editor.isDestroyed || readOnlyRef.current || blockIds.length === 0) return;
      const targetSet = new Set(blockIds);
      const tr = editor.state.tr;
      let changed = false;
      editor.state.doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const id = (node.attrs[BLOCK_ID] as string | null) ?? null;
        if (!id || !targetSet.has(id)) return false;
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_PROVENANCE]: next });
        changed = true;
        return false;
      });
      if (changed) {
        editor.view.dispatch(tr);
        setTraceVersion((v) => v + 1);
      }
    },
    [editor],
  );

  const handleJumpToAgentChange = useCallback(() => {
    const root = bodyRef.current;
    if (!root) return;
    const el =
      root.querySelector<HTMLElement>(".is-agent-pending[data-block-id]") ??
      root.querySelector<HTMLElement>(".is-agent[data-block-id]");
    const bid = el?.getAttribute("data-block-id");
    if (bid) {
      scrollToAndFlashBlock(root, bid);
      return;
    }
    root.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  const hasTrustSignals = Boolean(
    !embedded &&
      nodeMeta &&
      (docAgents.length > 0 ||
        openProposals.length > 0 ||
        blockTrustStats.pendingAgentBlocks > 0 ||
        blockTrustStats.evidenceBlockCount > 0 ||
        (nodeMeta.reviewState && nodeMeta.reviewState !== "draft")),
  );

  // 本地改动 → 「保存中」。监听 ydoc 而不是 editor：编辑器只反映本文档，
  // 而 origin 能区分「我改的」和「远端合进来的」——远端改动不该反复闪「保存中」。
  // Hocuspocus 把远端更新按 provider 作为 origin 应用，比一比即可
  useEffect(() => {
    const onDocUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === providerRef.current) return;
      // IndexedDB 镜像回灌本地副本时也会触发 update，那不是「保存中」
      if (origin && origin === mirrorRef.current?.persistence) return;
      setSaveState("saving");
      // 改动还在继续时不要留着上次的「已保存」
      window.clearTimeout(savedTimer.current);
    };
    ydoc.on("update", onDocUpdate);
    return () => { ydoc.off("update", onDocUpdate); };
  }, [ydoc]);

  useEffect(() => () => { window.clearTimeout(savedTimer.current); }, []);

  // 切换文档时清掉选择器并重置落库版号
  useEffect(() => {
    setPicker(null);
    setBlockPicker(null);
    setImagePicker(null);
    setLinkedDbPicker(null);
    setCoverPickerOpen(false);
    flashedHashRef.current = "";
    setPersistedVersion(0);
  }, [nodeId]);

  // 外层标题变更（侧栏重命名 / 历史版本恢复）时，将最新标题同步回本地标题编辑器与缓存
  useEffect(() => {
    if (externalTitle === null || externalTitle === undefined) return;
    const nextTitle = typeof externalTitle === "string" ? externalTitle : externalTitle.title;
    localTitleEditedRef.current = null;
    setNodeMeta((cur) => (cur ? { ...cur, title: nextTitle } : cur));
    setTitleLive(nextTitle);
    const curMeta = nodeMetaRef.current ?? getCachedDocMeta(nodeId);
    if (curMeta) {
      putCachedDocMeta({ ...curMeta, title: nextTitle });
    }
    setExternalTitleVersion((v) => v + 1);
  }, [externalTitle, nodeId]);

  // 同步当前激活评论的高亮态（.syno-comment-mark[data-comment-active="true"]）
  useEffect(() => {
    const root = bodyRef.current;
    if (!root) return;
    for (const el of root.querySelectorAll<HTMLElement>("[data-comment-id]")) {
      const id = el.getAttribute("data-comment-id");
      if (activeCommentId && id === activeCommentId) {
        el.setAttribute("data-comment-active", "true");
      } else {
        el.removeAttribute("data-comment-active");
      }
    }
  }, [activeCommentId, docVersion]);

  // 外层删除根评论时，清理正文中对应 commentId 的高亮 mark
  useEffect(() => {
    if (!removeCommentSignal || !editor || editor.isDestroyed) return;
    editor.commands.unsetCommentMark(removeCommentSignal.commentId);
  }, [removeCommentSignal, editor]);

  // 外层点击评论线程时，滚动到正文对应评论高亮或块
  useEffect(() => {
    if (!focusCommentSignal || !bodyRef.current) return;
    const { commentId, blockId } = focusCommentSignal;
    const marks = bodyRef.current.querySelectorAll<HTMLElement>("[data-comment-id]");
    let matched: HTMLElement | null = null;
    for (const el of marks) {
      if (el.getAttribute("data-comment-id") === commentId) {
        matched = el;
        break;
      }
    }
    if (matched) {
      matched.scrollIntoView({ behavior: "smooth", block: "center" });
    } else if (blockId) {
      scrollToAndFlashBlock(bodyRef.current, blockId);
    }
  }, [focusCommentSignal]);

  // 延迟销毁 Y.Doc：React 19 StrictMode 在开发态会同步执行「挂载 → 清理 → 重新挂载」，
  // 并保留 useState 里的同一份 ydoc 与 useEditor 实例。若清理阶段同步调用 ydoc.destroy()，
  // 会提前触发 UndoManager.destroy() 把 undoManager 自身从 trackedOrigins 移除，使重挂后
  // 仅撤销生效而重做（redoStack）恒空。短延迟并在重挂时取消，既避开 StrictMode 误杀，
  // 也在真实卸载（晚于 useEditor 1ms 销毁编辑器）后彻底释放 Y.Doc 及其监听。
  const pendingYdocDestroyRef = useRef<{ doc: Y.Doc; timer: number } | null>(null);
  useEffect(() => {
    if (pendingYdocDestroyRef.current?.doc === ydoc) {
      window.clearTimeout(pendingYdocDestroyRef.current.timer);
      pendingYdocDestroyRef.current = null;
    }
    return () => {
      const timer = window.setTimeout(() => {
        if (pendingYdocDestroyRef.current?.timer === timer) {
          pendingYdocDestroyRef.current = null;
        }
        ydoc.destroy();
      }, 20);
      pendingYdocDestroyRef.current = { doc: ydoc, timer };
    };
  }, [ydoc]);

  const syncBadge = resolveSyncBadge(loadError, status, localReady, saveState);

  return (
    <>
      {!embedded && (
        <PageCoverBanner
          token={token}
          cover={pageCover}
          readOnly={isLocked}
          pickerOpen={coverPickerOpen}
          onPickerOpenChange={setCoverPickerOpen}
          onUpdateCover={(next) => handleUpdateProps({ cover: serializePageCover(next) })}
        />
      )}
      <div
        className={styles.wrap}
        data-testid={embedded ? "embedded-editor-wrap" : "editor-wrap"}
        data-embedded={embedded ? "true" : undefined}
        data-font={effectiveStyle.font ?? "sans"}
        data-small-text={effectiveStyle.smallText ? "true" : undefined}
        data-full-width={!embedded && effectiveStyle.fullWidth ? "true" : undefined}
        data-locked={isLocked ? "true" : undefined}
      >
        {!embedded && nodeMeta && (
          <div className={styles.pageHeader} data-page-header="true">
            <PageIdentityControls
              token={token}
              icon={pageIcon}
              cover={pageCover}
              readOnly={isLocked}
              onUpdateProps={handleUpdateProps}
            />
            <TitleEditor
              nodeId={nodeId}
              initialTitle={nodeMeta.title}
              externalVersion={externalTitleVersion}
              token={token}
              readOnly={isLocked}
              autoFocus={autoFocusTitle}
              onAutoFocused={onTitleAutoFocused}
              onTitleChange={(t) => {
                localTitleEditedRef.current = nodeId;
                setTitleLive(t);
                setNodeMeta((cur) => (cur ? { ...cur, title: t } : cur));
                const curMeta = nodeMetaRef.current ?? getCachedDocMeta(nodeId);
                if (curMeta) {
                  putCachedDocMeta({ ...curMeta, title: t });
                }
                onTitleChange?.(t);
              }}
            />
            {hasTrustSignals && (
              <Suspense fallback={null}>
                <DocTrustBar
                  nodeId={nodeId}
                  token={token}
                  readOnly={isLocked}
                  reviewState={nodeMeta.reviewState}
                  reviewDueAt={nodeMeta.reviewDueAt}
                  docAgents={docAgents}
                  pendingAgentBlocks={blockTrustStats.pendingAgentBlocks}
                  evidenceBlockCount={blockTrustStats.evidenceBlockCount}
                  totalBlocks={blockTrustStats.totalBlocks}
                  openProposalCount={openProposals.length}
                  inlineProposalCount={inlineProposals.length}
                  showInlineSuggestions={showInlineSuggestions}
                  onToggleInlineSuggestions={() => setShowInlineSuggestions((v) => !v)}
                  onOpenInbox={onOpenInbox}
                  onMarkAllBlocksReviewed={() => handleMarkBlocksReviewed()}
                  onReviewStateUpdated={(next) => {
                    setNodeMeta((cur) => (cur ? { ...cur, ...next } : cur));
                    const curMeta = nodeMetaRef.current ?? getCachedDocMeta(nodeId);
                    if (curMeta) putCachedDocMeta({ ...curMeta, ...next });
                    onNodesChangedRef.current?.();
                  }}
                  onAgentInterrupted={(principalId) => clearMcpAgentRef.current?.(principalId)}
                  onInboxChanged={onInboxChanged}
                />
              </Suspense>
            )}
          </div>
        )}
        {loadError && (
          <div className={styles.loadError} role="alert">
            <strong>文档没有打开</strong>
            <span>{loadError}</span>
          </div>
        )}
        <div
          ref={bodyRef}
          className={styles.body}
          onClick={(e) => {
            if (!embedded || !editor || isLocked) return;
            if (e.target === e.currentTarget) {
              editor.commands.focus("end");
            }
          }}
        >
          <EditorContent editor={editor} />
          {editor && !isLocked && (
            <BubbleToolbar
              editor={editor}
              onLinkClick={() => setShowLinkDialog(true)}
              onCommentClick={
                !embedded && onRequestInlineComment
                  ? ({ from, to, quote, blockId }) => {
                      onRequestInlineCommentRef.current?.({
                        nodeId: nodeIdRef.current,
                        quote,
                        blockId,
                        applyMark: (commentId: string) => {
                          if (editor.isDestroyed) return;
                          const maxPos = editor.state.doc.content.size;
                          const safeFrom = Math.max(0, Math.min(from, maxPos));
                          const safeTo = Math.max(safeFrom, Math.min(to, maxPos));
                          if (safeTo > safeFrom) {
                            editor
                              .chain()
                              .setTextSelection({ from: safeFrom, to: safeTo })
                              .setCommentMark(commentId)
                              .run();
                          }
                        },
                      });
                    }
                  : undefined
              }
            />
          )}
          {showLinkDialog && editor && (
            <Suspense fallback={null}>
              <LinkDialog editor={editor} onClose={() => setShowLinkDialog(false)} />
            </Suspense>
          )}
          {!isLocked && <BlockHandle editor={editor} containerRef={bodyRef} nodeId={nodeId} />}
          {editor && !isLocked && hasTableInDoc && (
            <Suspense fallback={null}>
              <TableControls editor={editor} containerRef={bodyRef} readOnly={isLocked} />
            </Suspense>
          )}
          {imagePicker && editor && !isLocked && (
            <Suspense fallback={null}>
              <ImageInsertPopover
                editor={editor}
                token={token}
                request={imagePicker}
                onClose={() => {
                  setImagePicker(null);
                  window.requestAnimationFrame(() => {
                    if (!editor.isDestroyed) editor.commands.focus();
                  });
                }}
              />
            </Suspense>
          )}
          <AuthorGutter
            editor={editor}
            containerRef={bodyRef}
            version={docVersion}
            selfId={traceRef.current.selfId}
            authors={authors}
            readOnly={isLocked}
            onMarkReviewed={(ids) => handleMarkBlocksReviewed(ids)}
            onUpdateProvenance={(ids, next) => handleUpdateBlocksProvenance(ids, next)}
          />
          {!embedded && editor && showInlineSuggestions && inlineProposals.length > 0 && (
            <Suspense fallback={null}>
              <InlineSuggestionsLayer
                editor={editor}
                containerRef={bodyRef}
                docVersion={docVersion}
                nodeId={nodeId}
                token={token}
                readOnly={isLocked}
                proposals={inlineProposals}
                onResolved={(proposalId) => {
                  setOpenProposals((prev) => prev.filter((p) => p.id !== proposalId));
                  setProposalVersion((v) => v + 1);
                }}
                onOpenInbox={onOpenInbox}
                onInboxChanged={onInboxChanged}
              />
            </Suspense>
          )}
          <Suspense fallback={null}>
            <LinkHoverPreview
              containerRef={bodyRef}
              token={token}
              onOpenHref={(href) => {
                openInternalHref(href, editor && !editor.isDestroyed ? editor.view : null);
              }}
            />
          </Suspense>
          {!embedded && (
            <Suspense fallback={null}>
              <BacklinksPanel
                nodeId={nodeId}
                token={token}
                version={persistedVersion}
                onOpenNode={(id) => onOpenNodeRef.current?.(id)}
              />
            </Suspense>
          )}
        </div>
        {linkedDbPicker && editor && !isLocked && (
          <Suspense fallback={null}>
            <LinkedDatabaseModal
              token={token}
              spaceId={nodeMeta?.spaceId ?? null}
              onSelect={(collectionId) => {
                const target = linkedDbPicker;
                setLinkedDbPicker(null);
                if (editor.isDestroyed) return;
                const pos = Math.max(0, Math.min(target.from, editor.state.doc.content.size));
                editor
                  .chain()
                  .focus()
                  .setTextSelection(pos)
                  .insertInlineDatabase({
                    collectionId,
                    viewType: "table",
                    linked: true,
                  })
                  .run();
              }}
              onClose={() => {
                setLinkedDbPicker(null);
                window.requestAnimationFrame(() => {
                  if (!editor.isDestroyed) editor.commands.focus();
                });
              }}
            />
          </Suspense>
        )}
        {picker && editor && (
          <Suspense fallback={null}>
            <PagePicker
              token={token}
              spaceId={nodeMeta?.spaceId ?? null}
              range={picker}
              onCreatedNode={() => onNodesChangedRef.current?.()}
              onPick={(node) => {
                const targetRange = picker;
                setPicker(null);
                insertNodeLink(editor, targetRange, node);
                window.requestAnimationFrame(() => {
                  if (!editor.isDestroyed) editor.commands.focus();
                });
              }}
              onPickUncreated={(title) => {
                const targetRange = picker;
                setPicker(null);
                insertUncreatedNodeLink(editor, targetRange, title);
                window.requestAnimationFrame(() => {
                  if (!editor.isDestroyed) editor.commands.focus();
                });
              }}
              onClose={() => {
                setPicker(null);
                window.requestAnimationFrame(() => {
                  if (!editor.isDestroyed) editor.commands.focus();
                });
              }}
            />
          </Suspense>
        )}
        {blockPicker && editor && (
          <Suspense fallback={null}>
            <BlockPicker
              token={token}
              spaceId={nodeMeta?.spaceId ?? null}
              defaultMode={blockPicker.mode}
              onPick={(hit, mode) => {
                const targetRange = blockPicker;
                setBlockPicker(null);
                if (mode === "embed") {
                  insertEmbedBlock(editor, targetRange, { nodeId: hit.nodeId, blockId: hit.blockId });
                } else {
                  insertBlockRefLink(editor, targetRange, hit);
                }
                window.requestAnimationFrame(() => {
                  if (!editor.isDestroyed) editor.commands.focus();
                });
              }}
              onClose={() => {
                setBlockPicker(null);
                window.requestAnimationFrame(() => {
                  if (!editor.isDestroyed) editor.commands.focus();
                });
              }}
            />
          </Suspense>
        )}
      </div>
      {!embedded && editor && headings.length >= 2 && (
        <Suspense fallback={null}>
          <MiniToc editor={editor} bodyRef={bodyRef} headings={headings} />
        </Suspense>
      )}
      {/* 仅在非静默同步态（连接中 / 同步中 / 已离线 / 异常）或操作报错时展示状态徽标 */}
      {(actionNotice || syncBadge) && (
        <div
          className={embedded ? styles.embeddedStatus : styles.statusBar}
          role="status"
          aria-live="polite"
          aria-label="协作连接状态"
          data-tone={actionNotice ? "error" : syncBadge?.tone}
        >
          <span>{actionNotice ?? syncBadge?.label}</span>
        </div>
      )}
      {!embedded && (
        <PasteMarkdownToast
          event={markdownPasteEvent}
          onDismiss={() => setMarkdownPasteEvent(null)}
        />
      )}
      {!embedded && agentUndoBanner && (
        <Suspense fallback={null}>
          <AgentUndoToast
            banner={agentUndoBanner}
            token={token}
            readOnly={isLocked}
            onJumpToChange={handleJumpToAgentChange}
            onDismiss={() => setAgentUndoBanner(null)}
          />
        </Suspense>
      )}
    </>
  );
}
