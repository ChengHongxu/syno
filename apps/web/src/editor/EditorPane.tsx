import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
// tippy 只给斜杠菜单 / @提及弹层用；放在编辑器里引入，别让它的 CSS 把
// 整个 vendor chunk 拖进登录页和首屏
import "tippy.js/dist/tippy.css";
import { useEditor, EditorContent } from "@tiptap/react";
import type { ResolvedPos } from "@tiptap/pm/model";
import type { EditorProps, EditorView } from "@tiptap/pm/view";
import type { MarkdownPasteEvent } from "@syno/editor";
import {
  createMentionSuggestion,
  formatPrincipalMentionText,
  principalMentionHref,
  type MentionItem,
} from "./mentionSuggestion.ts";
import { buildEditorExtensions } from "./editorNodeViews.ts";
import {
  resolveSyncBadge,
  useCollabCursors,
  useEditorCollab,
  type PresenceEntry,
} from "./useEditorCollab.ts";
import { useEditorAgentOverlays } from "./useEditorAgentOverlays.ts";
import { useEditorDocEffects } from "./useEditorDocEffects.ts";
import { EditorPickers } from "./EditorPickers.tsx";
import { registerActiveDocExporter } from "./activeDocExport.ts";
import TitleEditor from "./TitleEditor.tsx";
import BlockHandle from "./blocks/BlockHandle.tsx";
import { uploadImageFile } from "./blocks/imageUpload.ts";
import { PageCoverBanner, PageIdentityControls } from "./identity/PageIdentityHeader.tsx";
import { readPageCover, readPageIcon, serializePageCover } from "../lib/page-identity.ts";
import { AuthorGutter } from "./AuthorGutter.tsx";
import {
  nodeRefBlockTarget,
  nodeRefHref,
  scrollToAndFlashBlock,
  setPendingBlockFocus,
  uncreatedRefTitle,
} from "./nodelink/NodeLink.tsx";
import { invalidateNodePreviewCache } from "./nodelink/embedRuntime.ts";
import { BubbleToolbar } from "./BubbleToolbar.tsx";
import { callOp } from "../lib/api.ts";
import {
  getCachedDocMeta,
  putCachedDocMeta,
  readPageStyle,
  type PageStyle,
} from "../lib/doc-cache.ts";
import { parseYmd } from "../journal/local-date.ts";
import type { JournalActions } from "../journal/useJournalData.ts";
import styles from "./EditorPane.module.css";

export type { PresenceEntry };

const MiniToc = lazy(() => import("./MiniToc.tsx"));
const FindReplaceBar = lazy(() =>
  import("./FindReplaceBar.tsx").then((m) => ({ default: m.FindReplaceBar })),
);
const LinkDialog = lazy(() =>
  import("./LinkDialog.tsx").then((m) => ({ default: m.LinkDialog })),
);
const TableControls = lazy(() =>
  import("./blocks/TableControls.tsx").then((m) => ({ default: m.TableControls })),
);
const DocTrustBar = lazy(() =>
  import("./DocTrustBar.tsx").then((m) => ({ default: m.DocTrustBar })),
);
const SpaceGuidelinesModal = lazy(() => import("./SpaceGuidelinesModal.tsx"));
const PasteMarkdownToast = lazy(() =>
  import("./PasteMarkdownToast.tsx").then((m) => ({ default: m.PasteMarkdownToast })),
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
const JournalContextBar = lazy(() => import("../journal/JournalContextBar.tsx"));
const PagePropertiesBar = lazy(() => import("./PagePropertiesBar.tsx"));

export interface NodeMeta {
  id: string;
  title: string;
  spaceId: string;
  props?: Record<string, unknown>;
  reviewState?: string;
  epistemicTier?: string;
  staleReason?: string | null;
  taintedByNodeId?: string | null;
  reviewDueAt?: string | null;
  verifiedAt?: string | null;
  updatedAt?: string;
}

interface Props {
  onOpenJournal?: JournalActions["onOpenJournal"];
  onDispatchAgent?: JournalActions["onDispatchAgent"];
  journalPeekCloseSignal?: number;
  onJournalPeekChange?: (open: boolean) => void;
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
  statusPlacement?: "corner" | "inline";
  hideMiniToc?: boolean;
  /** 当前文档的在线主体列表变化时回调，用于侧栏的"Agent 在线" */
  onPresenceChange?: (present: PresenceEntry[]) => void;
  /** 页面级排版样式与锁定状态（来自节点 props.pageStyle） */
  pageStyle?: PageStyle;
  /** 外层受控节点 props（图标、封面等变更立即双向同步） */
  nodeProps?: Record<string, unknown>;
  spaceDefaultTags?: string[];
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
  /** 外层点击评论线程时滚动并聚焦到正文对应评论或块 */
  focusCommentSignal?: { commentId: string; blockId: string | null; seq: number } | null;
  /** 收件箱/提案状态发生变更时通知外层刷新未读角标 */
  onInboxChanged?: () => void;
  /** 从文档内引导打开提案收件箱 */
  onOpenInbox?: () => void;
  /** 从反向链接栏打开当前文档的关系图谱 */
  onOpenGraph?: () => void;
  /** 外层已持有的节点元信息（用于首帧立即绘制标题与页头，避免空标题闪烁） */
  initialNodeMeta?: NodeMeta;
  /** 外层传入的 initialNodeMeta 是否刚刚通过 node.get 新鲜拉取，可直接跳过重复 node.get */
  initialNodeMetaFresh?: boolean;
}

interface FindBarState {
  open: boolean;
  initialQuery: string;
  showReplace: boolean;
  focusSeq: number;
}

interface AgentDispatchHint {
  agentId: string;
  mention: string;
  from: number;
  to: number;
  steps: number;
  top: number;
  allowTab: boolean;
}

const TAB_RESERVED_NODES = new Set(["listItem", "taskItem", "tableCell", "tableHeader", "codeBlock"]);

function canDispatchWithTab($pos: ResolvedPos): boolean {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if (TAB_RESERVED_NODES.has($pos.node(depth).type.name)) return false;
  }
  return true;
}

function uploadInsertedImages(
  view: EditorView,
  files: File[],
  startPos: number,
  token: string,
): void {
  void (async () => {
    let cursor = startPos;
    for (const file of files) {
      try {
        const uploaded = await uploadImageFile(file, token);
        if (view.isDestroyed) return;
        const imgType = view.state.schema.nodes["image"];
        if (!imgType) return;
        const node = imgType.create({
          src: uploaded.url,
          alt: uploaded.name,
          align: "center",
        });
        const pos = Math.min(cursor, view.state.doc.content.size);
        view.dispatch(view.state.tr.insert(pos, node));
        cursor = pos + node.nodeSize;
      } catch {
        // 单张图片上传失败不中断其余图片与编辑状态
      }
    }
  })();
}

/**
 * 编辑窗格：标题 + Tiptap + Yjs + Hocuspocus。
 */
const EditorPane = memo(function EditorPane({
  nodeId,
  token,
  onTitleChange,
  onOpenNode,
  onNavigateNode,
  onNodesChanged,
  onPresenceChange,
  pageStyle,
  nodeProps,
  spaceDefaultTags,
  onUpdateProps,
  onWordCountChange,
  onMetaLoaded,
  onSaved,
  readOnly = false,
  embedded = false,
  statusPlacement = embedded ? "inline" : "corner",
  hideMiniToc = false,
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
  onOpenGraph,
  onOpenJournal, onDispatchAgent, journalPeekCloseSignal, onJournalPeekChange,
  initialNodeMeta,
  initialNodeMetaFresh = false,
}: Props) {
  const [nodeMeta, setNodeMeta] = useState<NodeMeta | null>(
    () => getCachedDocMeta(nodeId) ?? (initialNodeMeta?.id === nodeId ? initialNodeMeta : null),
  );
  const [titleLive, setTitleLive] = useState(
    () =>
      getCachedDocMeta(nodeId)?.title ??
      (initialNodeMeta?.id === nodeId ? initialNodeMeta.title : ""),
  );
  const initialNodeMetaRef = useRef(initialNodeMeta);
  initialNodeMetaRef.current = initialNodeMeta;
  const initialNodeMetaFreshRef = useRef(initialNodeMetaFresh);
  initialNodeMetaFreshRef.current = initialNodeMetaFresh;
  const titleLiveRef = useRef(titleLive);
  titleLiveRef.current = titleLive;
  const localTitleEditedRef = useRef<string | null>(null);
  const [externalTitleVersion, setExternalTitleVersion] = useState(0);
  const [markdownPasteEvent, setMarkdownPasteEvent] = useState<MarkdownPasteEvent | null>(null);
  const onMarkdownPasteRef = useRef<(ev: MarkdownPasteEvent) => void>(() => {});
  onMarkdownPasteRef.current = (ev: MarkdownPasteEvent) => setMarkdownPasteEvent(ev);
  useEffect(() => {
    setMarkdownPasteEvent(null);
  }, [nodeId]);

  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const [guidelinesDialog, setGuidelinesDialog] = useState<{ spaceId: string; trigger: HTMLButtonElement } | null>(null);
  const [showLinkDialog, setShowLinkDialog] = useState(false);
  const [findBar, setFindBar] = useState<FindBarState>({
    open: false,
    initialQuery: "",
    showReplace: false,
    focusSeq: 0,
  });

  const effectiveProps = nodeProps ?? nodeMeta?.props;
  const journalDate = !embedded && typeof effectiveProps?.journalDate === "string" ? effectiveProps.journalDate : undefined;
  const validJournalDate = journalDate && parseYmd(journalDate) ? journalDate : undefined;
  const pageIcon = useMemo(() => readPageIcon(effectiveProps), [effectiveProps]);
  const pageCover = useMemo(() => readPageCover(effectiveProps), [effectiveProps]);
  const effectiveStyle = useMemo<PageStyle>(
    () => pageStyle ?? readPageStyle(effectiveProps),
    [pageStyle, effectiveProps],
  );

  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const actionNoticeTimerRef = useRef<number | undefined>(undefined);
  const showActionNotice = useCallback((msg: string) => {
    setActionNotice(msg);
    window.clearTimeout(actionNoticeTimerRef.current);
    actionNoticeTimerRef.current = window.setTimeout(() => setActionNotice(null), 4500);
  }, []);
  useEffect(() => () => { window.clearTimeout(actionNoticeTimerRef.current); }, []);

  const bodyRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef(token);
  useEffect(() => { tokenRef.current = token; }, [token]);
  const nodeIdRef = useRef(nodeId);
  useEffect(() => { nodeIdRef.current = nodeId; }, [nodeId]);
  const effectiveOpenNode = onNavigateNode ?? onOpenNode;
  const onOpenNodeRef = useRef(effectiveOpenNode);
  useEffect(() => { onOpenNodeRef.current = effectiveOpenNode; }, [effectiveOpenNode]);
  const onNodesChangedRef = useRef(onNodesChanged);
  useEffect(() => { onNodesChangedRef.current = onNodesChanged; }, [onNodesChanged]);
  const nodeMetaRef = useRef(nodeMeta);
  useEffect(() => { nodeMetaRef.current = nodeMeta; }, [nodeMeta]);
  const onMetaLoadedRef = useRef(onMetaLoaded);
  onMetaLoadedRef.current = onMetaLoaded;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onSelectCommentRef = useRef(onSelectComment);
  onSelectCommentRef.current = onSelectComment;
  const onRequestInlineCommentRef = useRef(onRequestInlineComment);
  onRequestInlineCommentRef.current = onRequestInlineComment;

  const readOnlyRef = useRef(Boolean(effectiveStyle.locked || readOnly));

  const overlays = useEditorAgentOverlays({
    nodeId,
    token,
    embedded,
    readOnlyRef,
    bodyRef,
  });

  const refreshExternalMeta = useCallback(
    (editorId?: string) => {
      const fromSelf = Boolean(editorId && editorId === overlays.traceRef.current.selfId);
      callOp<{ node: NodeMeta }>("node.get", { nodeId, includeDoc: false }, token)
        .then((data) => {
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
    },
    [nodeId, token, overlays.traceRef],
  );

  const collab = useEditorCollab({
    nodeId,
    token,
    readOnlyRef,
    onPresenceChange,
    onProposalUpdated: overlays.bumpProposalVersion,
    onExternalDocUpdated: (payload) => {
      overlays.notifyExternalAgentEdit(payload);
      refreshExternalMeta(payload.editorId);
    },
    onExternalMetaUpdated: refreshExternalMeta,
    onSaved: () => {
      invalidateNodePreviewCache(nodeIdRef.current);
      onSavedRef.current?.();
    },
  });

  const isLocked = Boolean(effectiveStyle.locked || readOnly || collab.serverReadOnly || collab.accessDenied);
  readOnlyRef.current = isLocked;

  const handleUpdateProps = useCallback(
    (patch: Record<string, unknown>) => {
      if (onUpdateProps) {
        return onUpdateProps(patch);
      }
      const prev = nodeMetaRef.current?.props ?? {};
      const next: Record<string, unknown> = { ...prev };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null) delete next[k];
        else next[k] = v;
      }
      setNodeMeta((cur) => (cur ? { ...cur, props: next } : cur));
      return callOp<{ node: NodeMeta }>("node.updateProps", { nodeId, props: patch }, token)
        .then((res) => {
          setNodeMeta((cur) =>
            cur ? { ...cur, props: res.node.props, updatedAt: res.node.updatedAt } : res.node,
          );
          putCachedDocMeta(res.node);
          onMetaLoadedRef.current?.(res.node);
        })
        .catch(() => {
          setNodeMeta((cur) => (cur ? { ...cur, props: prev } : cur));
        });
    },
    [nodeId, token, onUpdateProps],
  );

  const [dispatchHint, setDispatchHint] = useState<AgentDispatchHint | null>(null);
  const dispatchHintRef = useRef<AgentDispatchHint | null>(null);
  const updateDispatchHint = useCallback((hint: AgentDispatchHint | null) => {
    dispatchHintRef.current = hint;
    setDispatchHint(hint);
  }, []);
  useEffect(() => updateDispatchHint(null), [nodeId, isLocked, updateDispatchHint]);

  const dispatchAgent = useCallback((instruction: string, agentId?: string) => {
    if (readOnlyRef.current) return;
    updateDispatchHint(null);
    window.dispatchEvent(new CustomEvent("syno:open-agent-dispatch", {
      detail: {
        agentId,
        instruction,
        nodeId: nodeIdRef.current,
        nodeTitle: titleLiveRef.current,
        spaceId: nodeMetaRef.current?.spaceId,
      },
    }));
  }, [updateDispatchHint]);

  const dispatchMention = useCallback((view: EditorView) => {
    const hint = dispatchHintRef.current;
    if (!hint || view.composing) return;
    const text = view.state.selection.$from.parent.textContent.trim();
    dispatchAgent(text === hint.mention ? "" : text.replace(/\s+/g, " "), hint.agentId);
  }, [dispatchAgent]);

  const mentionSuggestion = useMemo(() => {
    const suggestion = createMentionSuggestion(() => tokenRef.current, () => nodeIdRef.current);
    return {
      ...suggestion,
      command: ((args) => {
        const item = args.props as MentionItem;
        const { view } = args.editor;
        const before = view.state.doc;
        suggestion.command?.(args);
        if (item.kind !== "agent" || readOnlyRef.current || view.state.doc === before) return;
        const { selection } = view.state;
        const body = bodyRef.current;
        if (!body || view.composing) return;
        const mention = formatPrincipalMentionText(item);
        updateDispatchHint({
          agentId: item.id,
          mention,
          from: args.range.from,
          to: args.range.from + mention.length,
          steps: 0,
          top: view.coordsAtPos(selection.from).top - body.getBoundingClientRect().top,
          allowTab: canDispatchWithTab(selection.$from),
        });
      }) as NonNullable<typeof suggestion.command>,
    };
  }, [updateDispatchHint]);

  const inFlightUncreatedRef = useRef<Set<string>>(new Set());
  const openInternalHref = useCallback(
    (href: string, activeView?: EditorView | null): boolean => {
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
            window.setTimeout(() => onOpenNodeRef.current?.(created.node.id), 220);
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

      const parsed = nodeRefBlockTarget(href);
      if (!parsed) return false;
      if (parsed.nodeId === nodeIdRef.current) {
        if (parsed.blockId) scrollToAndFlashBlock(bodyRef.current, parsed.blockId);
        return true;
      }
      if (parsed.blockId) setPendingBlockFocus(parsed.nodeId, parsed.blockId);
      onOpenNodeRef.current?.(parsed.nodeId);
      return true;
    },
    [showActionNotice],
  );

  const openFindBarFromView = useCallback((view: EditorView | null, showReplace: boolean) => {
    let selectedQuery = "";
    if (view && !view.isDestroyed && !view.state.selection.empty) {
      const { from, to } = view.state.selection;
      const snippet = view.state.doc.textBetween(from, to, "\n").trim();
      if (snippet && !snippet.includes("\n") && snippet.length <= 80) {
        selectedQuery = snippet;
      }
    }
    setFindBar((prev) => ({
      open: true,
      initialQuery: selectedQuery || (prev.open ? "" : prev.initialQuery),
      showReplace: showReplace && !readOnlyRef.current,
      focusSeq: prev.focusSeq + 1,
    }));
  }, []);

  // 拉取节点元信息（标题与属性）：优先使用外层传入的新鲜元信息跳过重复 node.get
  useEffect(() => {
    let cancelled = false;
    localTitleEditedRef.current = null;
    const cached = getCachedDocMeta(nodeId);
    const passed = initialNodeMetaRef.current?.id === nodeId ? initialNodeMetaRef.current : null;
    const immediate = cached ?? passed;
    if (immediate) {
      setNodeMeta(immediate);
      setTitleLive(immediate.title);
    }
    collab.setLoadError(null);
    if (initialNodeMetaFreshRef.current && passed) {
      putCachedDocMeta(passed);
      return () => {
        cancelled = true;
      };
    }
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
        if (!immediate) setNodeMeta(null);
        collab.setLoadError(`无法读取文档信息：${e instanceof Error ? e.message : String(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeId, token, collab.setLoadError]);

  // 切换文档时关闭覆盖弹层与查找栏
  useEffect(() => {
    setCoverPickerOpen(false);
    setFindBar((prev) =>
      prev.open ? { open: false, initialQuery: "", showReplace: false, focusSeq: 0 } : prev,
    );
  }, [nodeId]);

  useEffect(() => {
    if (externalTitle === null || externalTitle === undefined) return;
    const nextTitle = typeof externalTitle === "string" ? externalTitle : externalTitle.title;
    localTitleEditedRef.current = null;
    setNodeMeta((cur) => (cur ? { ...cur, title: nextTitle } : cur));
    setTitleLive(nextTitle);
    const curMeta = nodeMetaRef.current ?? getCachedDocMeta(nodeId);
    if (curMeta) putCachedDocMeta({ ...curMeta, title: nextTitle });
    setExternalTitleVersion((v) => v + 1);
  }, [externalTitle, nodeId]);

  const extensions = useMemo(
    () =>
      buildEditorExtensions({
        ydoc: collab.ydoc,
        mentionSuggestion,
        getTraceOptions: () => overlays.traceRef.current,
        onMarkdownPaste: (ev) => onMarkdownPasteRef.current(ev),
      }),
    [collab.ydoc, mentionSuggestion, overlays.traceRef],
  );

  const openInternalHrefRef = useRef(openInternalHref);
  openInternalHrefRef.current = openInternalHref;
  const openFindBarFromViewRef = useRef(openFindBarFromView);
  openFindBarFromViewRef.current = openFindBarFromView;

  const editorProps = useMemo<EditorProps>(
    () => ({
      attributes: { class: "tiptap", spellcheck: "false" },
      handleClick(view, _pos, event) {
        const target = event.target as HTMLElement | null;
        const commentEl = target?.closest("[data-comment-id]") as HTMLElement | null;
        const commentId = commentEl?.getAttribute("data-comment-id")?.trim();
        if (commentId && onSelectCommentRef.current) {
          onSelectCommentRef.current(commentId);
          return false;
        }

        const domSel = window.getSelection();
        if (domSel && !domSel.isCollapsed) return false;

        const mentionEl = target?.closest(".mention[data-id]") as HTMLElement | null;
        const mentionId = mentionEl?.getAttribute("data-id")?.trim();
        if (mentionId) {
          event.preventDefault();
          onOpenNodeRef.current?.(mentionId);
          return true;
        }

        const anchor = target?.closest("a");
        const href = anchor?.getAttribute("href");
        if (!href) return false;

        // 主体提及（/u/<principalId>）不触发浏览器跳转，防止离开工作区
        if (href.startsWith("/u/")) {
          event.preventDefault();
          return true;
        }

        if (openInternalHrefRef.current(href, view)) {
          event.preventDefault();
          return true;
        }

        if ((readOnlyRef.current || event.metaKey || event.ctrlKey) && /^https?:\/\//i.test(href)) {
          event.preventDefault();
          window.open(href, "_blank", "noopener,noreferrer");
          return true;
        }
        return false;
      },
      handleKeyDown(view, event) {
        if (event.isComposing || event.keyCode === 229 || view.composing) return false;
        if (dispatchHintRef.current && !readOnlyRef.current) {
          if (event.key === "Escape" || (
            event.key === "Tab" && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey &&
            canDispatchWithTab(view.state.selection.$from)
          )) {
            event.preventDefault();
            event.stopPropagation();
            if (event.key === "Tab") dispatchMention(view);
            else updateDispatchHint(null);
            return true;
          }
          if (event.key === "@") updateDispatchHint(null);
        }
        if ((event.metaKey || event.ctrlKey) && !event.altKey) {
          const key = event.key.toLowerCase();
          if (key === "f") {
            event.preventDefault();
            event.stopPropagation();
            openFindBarFromViewRef.current(view, false);
            return true;
          }
          if (key === "h" && !readOnlyRef.current) {
            event.preventDefault();
            event.stopPropagation();
            openFindBarFromViewRef.current(view, true);
            return true;
          }
          // ⌘K 有文字选区时打开行内链接对话框，无选区时让 Shell 的全局 ⌘K 接管
          if (key === "k" && !view.state.selection.empty) {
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
        uploadInsertedImages(view, files, view.state.selection.from, tokenRef.current);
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
        uploadInsertedImages(
          view,
          files,
          coords?.pos ?? view.state.selection.from,
          tokenRef.current,
        );
        return true;
      },
    }),
    [dispatchMention, updateDispatchHint],
  );

  const mountedEditor = useEditor({
    // 延迟到挂载后再创建，避免按需加载 chunk 解析期间游离实例被 1ms 定时器提前销毁
    immediatelyRender: false,
    extensions,
    editorProps,
    onTransaction({ transaction, editor }) {
      const hint = dispatchHintRef.current;
      if (!hint || !(transaction.docChanged || transaction.selectionSet)) return;
      const start = transaction.mapping.mapResult(hint.from, 1);
      const end = transaction.mapping.mapResult(hint.to, -1);
      const { doc, selection: { $from, empty } } = editor.state;
      const steps = hint.steps + (transaction.docChanged && !editor.view.composing ? 1 : 0);
      const href = principalMentionHref(hint.agentId);
      if (
        !empty || start.deleted || end.deleted || start.pos >= end.pos ||
        start.pos < $from.start() || end.pos > $from.end() || steps >= 12 ||
        $from.parent.type.name === "codeBlock" || doc.textBetween(start.pos, end.pos) !== hint.mention ||
        !doc.slice(start.pos, end.pos).content.content.every((node) =>
          node.isText && node.marks.some((mark) => mark.type.name === "link" && mark.attrs.href === href)
        )
      ) {
        updateDispatchHint(null);
        return;
      }

      const allowTab = canDispatchWithTab($from);
      const mappedHint = { ...hint, from: start.pos, to: end.pos, steps, allowTab };
      if (allowTab !== hint.allowTab) updateDispatchHint(mappedHint);
      else dispatchHintRef.current = mappedHint;
    },
    onBlur: () => updateDispatchHint(null),
  });

  const editor = collab.accessDenied ? null : mountedEditor;
  useEffect(() => {
    if (collab.accessDenied) mountedEditor?.destroy();
  }, [collab.accessDenied, mountedEditor]);

  // 实时多人 / Agent 协同光标挂载
  useCollabCursors(editor, collab.awareness);

  // 为单页 HTML / PDF 打印导出注册活跃文档快照
  useEffect(() => {
    if (embedded || !editor) return;
    return registerActiveDocExporter(() => {
      if (editor.isDestroyed) return null;
      return {
        title: titleLiveRef.current || "无标题",
        bodyHtml: editor.getHTML(),
        font: effectiveStyle.font,
      };
    });
  }, [embedded, editor, effectiveStyle.font]);

  // 查找浮层已打开时，按 ⌘F / ⌘H 重新聚焦查找输入框
  useEffect(() => {
    if (!findBar.open || !editor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "f" || (key === "h" && !readOnlyRef.current)) {
        e.preventDefault();
        openFindBarFromView(editor.isDestroyed ? null : editor.view, key === "h");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [findBar.open, editor, openFindBarFromView]);

  useEffect(() => {
    overlays.syncAuthorTrace(editor);
  }, [editor, overlays.syncAuthorTrace]);

  const handleMarkBlocksReviewed = useMemo(
    () => overlays.createMarkBlocksReviewed(editor),
    [editor, overlays.createMarkBlocksReviewed],
  );
  const handleUpdateBlocksProvenance = useMemo(
    () => overlays.createUpdateBlocksProvenance(editor),
    [editor, overlays.createUpdateBlocksProvenance],
  );

  const { docVersion, headings, hasTableInDoc, blockTrustStats } = useEditorDocEffects({
    editor,
    nodeId,
    spaceId: nodeMeta?.spaceId ?? null,
    token,
    isLocked,
    bodyRef,
    traceRef: overlays.traceRef,
    traceVersion: overlays.traceVersion,
    activeCommentId,
    removeCommentSignal,
    focusCommentSignal,
    onWordCountChange,
    onOpenNode: effectiveOpenNode,
    onNodesChanged,
  });

  const hasTrustSignals = Boolean(
    nodeMeta &&
      (collab.docAgents.length > 0 ||
        overlays.openProposals.length > 0 ||
        blockTrustStats.pendingAgentBlocks > 0 ||
        blockTrustStats.evidenceBlockCount > 0 ||
        Boolean(nodeMeta.staleReason) ||
        nodeMeta.epistemicTier === "agent_unreviewed"),
  );

  if (collab.accessDenied) {
    return <div className={styles.loadError} role="alert">{collab.loadError}</div>;
  }

  const syncBadge = resolveSyncBadge(
    collab.loadError,
    collab.status,
    collab.localReady,
    collab.saveState,
    collab.showSlowSync,
  );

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
      {findBar.open && editor && (
        <Suspense fallback={null}>
          <FindReplaceBar
            editor={editor}
            readOnly={isLocked}
            embedded={embedded}
            initialQuery={findBar.initialQuery}
            showReplaceInitial={findBar.showReplace}
            focusSeq={findBar.focusSeq}
            onClose={() => setFindBar((prev) => ({ ...prev, open: false }))}
          />
        </Suspense>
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
          <header className={styles.pageHeader}>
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
                if (curMeta) putCachedDocMeta({ ...curMeta, title: t });
                onTitleChange?.(t);
              }}
            />
            <Suspense fallback={null}>
              <PagePropertiesBar
                key={nodeId}
                token={token}
                props={effectiveProps}
                spaceDefaultTags={spaceDefaultTags}
                readOnly={isLocked}
                onUpdateProps={handleUpdateProps}
              />
            </Suspense>
            {validJournalDate && onOpenJournal && effectiveOpenNode && onDispatchAgent && (
              <Suspense fallback={null}>
                <JournalContextBar key={`${nodeId}:${validJournalDate}`} token={token} date={validJournalDate}
                  spaceId={nodeMeta.spaceId} onOpenJournal={onOpenJournal} onOpenRecord={effectiveOpenNode} onDispatchAgent={onDispatchAgent}
                  peekCloseSignal={journalPeekCloseSignal} onPeekChange={onJournalPeekChange} />
              </Suspense>
            )}
          </header>
        )}
        {hasTrustSignals && nodeMeta && (
          <Suspense fallback={null}>
            <DocTrustBar
              key={nodeId}
              nodeId={nodeId}
              token={token}
              readOnly={isLocked}
              reviewState={nodeMeta.reviewState}
              epistemicTier={nodeMeta.epistemicTier}
              staleReason={nodeMeta.staleReason}
              taintedByNodeId={nodeMeta.taintedByNodeId}
              reviewDueAt={nodeMeta.reviewDueAt}
              docAgents={collab.docAgents}
              pendingAgentBlocks={blockTrustStats.pendingAgentBlocks}
              evidenceBlockCount={blockTrustStats.evidenceBlockCount}
              totalBlocks={blockTrustStats.totalBlocks}
              openProposalCount={overlays.openProposals.length}
              inlineProposalCount={overlays.inlineProposals.length}
              showInlineSuggestions={overlays.showInlineSuggestions}
              onToggleInlineSuggestions={() =>
                overlays.setShowInlineSuggestions((v) => !v)
              }
              onOpenInbox={onOpenInbox}
              onOpenNode={effectiveOpenNode}
              onOpenGuidelines={nodeMeta.spaceId
                ? (trigger) => setGuidelinesDialog({ spaceId: nodeMeta.spaceId, trigger })
                : undefined}
              onMarkAllBlocksReviewed={() => handleMarkBlocksReviewed()}
              onReviewStateUpdated={(next) => {
                setNodeMeta((cur) => (cur ? { ...cur, ...next } : cur));
                const curMeta = nodeMetaRef.current ?? getCachedDocMeta(nodeId);
                if (curMeta) putCachedDocMeta({ ...curMeta, ...next });
                onNodesChangedRef.current?.();
              }}
              onAgentInterrupted={(principalId) => collab.clearMcpAgent(principalId)}
              onInboxChanged={onInboxChanged}
            />
          </Suspense>
        )}
        {collab.loadError && (
          <div className={styles.loadError} role="alert">
            <strong>文档没有打开</strong>
            <span>{collab.loadError}</span>
          </div>
        )}
        <div
          ref={bodyRef}
          className={styles.body}
          onClick={(e) => {
            if (!embedded || !editor || isLocked) return;
            if (e.target === e.currentTarget) editor.commands.focus("end");
          }}
        >
          {!collab.synced &&
            !collab.loadError &&
            collab.status !== "error" &&
            docVersion === 0 &&
            (!editor || editor.state.doc.content.size <= 2) && (
              <div
                aria-busy="true"
                aria-label="正在同步文档内容"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "var(--space-sm)",
                  padding: "var(--space-sm) 0",
                  pointerEvents: "none",
                }}
              >
                {[88, 72, 80, 56].map((w, i) => (
                  <div
                    key={i}
                    style={{
                      height: 16,
                      width: `${w}%`,
                      borderRadius: "var(--radius-sm)",
                      background: "var(--surface-sunk)",
                    }}
                  />
                ))}
              </div>
            )}
          <EditorContent editor={editor} />
          {dispatchHint && editor && !isLocked && (
            <div
              className={styles.dispatchHint}
              style={{ top: dispatchHint.top }}
              onMouseDown={(e) => e.preventDefault()}
              data-testid="agent-dispatch-hint"
            >
              <span>向 {dispatchHint.mention}</span>
              <button
                type="button"
                aria-keyshortcuts={dispatchHint.allowTab ? "Tab" : undefined}
                onClick={() => dispatchMention(editor.view)}
              >
                派发任务 {dispatchHint.allowTab && <kbd>Tab</kbd>}
              </button>
              <button type="button" onClick={() => updateDispatchHint(null)}>忽略</button>
            </div>
          )}
          {editor && !isLocked && (
            <BubbleToolbar
              editor={editor}
              onDispatchAgent={dispatchAgent}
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
          <AuthorGutter
            editor={editor}
            containerRef={bodyRef}
            version={docVersion}
            selfId={overlays.traceRef.current.selfId}
            authors={overlays.authors}
            readOnly={isLocked}
            onMarkReviewed={(ids) => handleMarkBlocksReviewed(ids)}
            onUpdateProvenance={(ids, next) => handleUpdateBlocksProvenance(ids, next)}
          />
          {!embedded &&
            editor &&
            overlays.showInlineSuggestions &&
            overlays.inlineProposals.length > 0 && (
              <Suspense fallback={null}>
                <InlineSuggestionsLayer
                  editor={editor}
                  containerRef={bodyRef}
                  docVersion={docVersion}
                  nodeId={nodeId}
                  token={token}
                  readOnly={isLocked}
                  proposals={overlays.inlineProposals}
                  onResolved={(proposalId) => {
                    overlays.setOpenProposals((prev) => prev.filter((p) => p.id !== proposalId));
                    overlays.bumpProposalVersion();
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
                version={collab.persistedVersion}
                onOpenNode={(id) => onOpenNodeRef.current?.(id)}
                onOpenGraph={onOpenGraph}
              />
            </Suspense>
          )}
        </div>
        <EditorPickers
          editor={editor}
          nodeId={nodeId}
          spaceId={nodeMeta?.spaceId ?? null}
          token={token}
          readOnly={isLocked}
          onNodesChanged={() => onNodesChangedRef.current?.()}
          onOpenNode={(id) => onOpenNodeRef.current?.(id)}
          onError={collab.setLoadError}
        />
      </div>
      {guidelinesDialog && (
        <Suspense fallback={null}>
          <SpaceGuidelinesModal
            open
            token={token}
            spaceId={guidelinesDialog.spaceId}
            readOnly={isLocked}
            onClose={() => {
              setGuidelinesDialog(null);
              if (guidelinesDialog.trigger.isConnected) {
                guidelinesDialog.trigger.focus({ preventScroll: true });
              } else {
                editor?.commands.focus(undefined, { scrollIntoView: false });
              }
            }}
          />
        </Suspense>
      )}
      {!embedded && !hideMiniToc && editor && headings.length >= 2 && (
        <Suspense fallback={null}>
          <MiniToc editor={editor} bodyRef={bodyRef} headings={headings} />
        </Suspense>
      )}
      {(actionNotice || syncBadge) && (
        <div
          className={statusPlacement === "inline" ? styles.embeddedStatus : styles.statusBar}
          role="status"
          aria-live="polite"
          aria-label="协作连接状态"
          data-tone={actionNotice ? "error" : syncBadge?.tone}
        >
          <span>{actionNotice ?? syncBadge?.label}</span>
        </div>
      )}
      {!embedded && markdownPasteEvent && (
        <Suspense fallback={null}>
          <PasteMarkdownToast
            event={markdownPasteEvent}
            onDismiss={() => setMarkdownPasteEvent(null)}
          />
        </Suspense>
      )}
      {!embedded && overlays.agentUndoBanner && (
        <Suspense fallback={null}>
          <AgentUndoToast
            banner={overlays.agentUndoBanner}
            token={token}
            readOnly={isLocked}
            onJumpToChange={overlays.handleJumpToAgentChange}
            onDismiss={() => overlays.setAgentUndoBanner(null)}
          />
        </Suspense>
      )}
    </>
  );
});

export default EditorPane;
