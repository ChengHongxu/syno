import { useEffect, useState, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import {
  AuthorTrace,
  AuthorTraceKey,
  EditStamp,
  inkOwner,
  synoExtensions,
  type AuthorTraceOptions,
} from "@syno/editor";
import Link from "@tiptap/extension-link";
import Mention from "@tiptap/extension-mention";
import { collaborationField } from "./collab-field.ts";
import { SlashMenu } from "./slash/SlashMenu.ts";
import { createMentionSuggestion } from "./mentionSuggestion.ts";
import TitleEditor from "./TitleEditor.tsx";
import BlockHandle from "./blocks/BlockHandle.tsx";
import { AuthorGutter, type GutterAuthor } from "./AuthorGutter.tsx";
import { BlockShortcut } from "./blocks/BlockShortcut.ts";
import { BlockSelection } from "./blocks/BlockSelection.ts";
import { NodeLink, PAGE_PICKER_EVENT, insertNodeLink, nodeRefId, type PagePickerRequest } from "./nodelink/NodeLink.tsx";
import { PagePicker } from "./nodelink/PagePicker.tsx";
import { BacklinksPanel } from "./nodelink/BacklinksPanel.tsx";
import { BubbleToolbar } from "./BubbleToolbar.tsx";
import { LinkDialog } from "./LinkDialog.tsx";
import { callOp, getPrincipalId, getPrincipalSelf } from "../lib/api.ts";
import { forgetCachedDocMeta, getCachedDocMeta, putCachedDocMeta } from "../lib/doc-cache.ts";
import { openLocalMirror, type LocalMirror } from "./offline.ts";
import styles from "./EditorPane.module.css";

type ConnStatus = "connecting" | "connected" | "error";

interface NodeMeta {
  id: string;
  title: string;
  spaceId: string;
}

interface Props {
  nodeId: string;
  token: string;
  onTitleChange?: (title: string) => void;
  /** 跳到另一篇文档（反链面板、正文里的页面引用） */
  onOpenNode?: (nodeId: string) => void;
  /** 当前文档的在线主体列表变化时回调，用于侧栏的"Agent 在线" */
  onPresenceChange?: (present: PresenceEntry[]) => void;
}

/** awareness 上对外可见的在线主体条目。 */
export interface PresenceEntry {
  principalId: string;
  kind: "human" | "agent" | "service";
  displayName: string;
  /** 当前活动：编辑 = 正在写入，只在线 = 正在查看。 */
  activity: "viewing" | "editing";
}

/**
 * 保存状态。
 *
 * 「连接着」和「已经落库」是两件事：WebSocket 连着只说明改动到了服务端内存，
 * 服务端按 debounce 才投影进数据库。状态条必须分开说，否则用户看到「已同步」
 * 时以为已经存好了，其实服务端一崩这段就没了。
 */
type SaveState = "idle" | "saving" | "saved" | "failed";

/** 连接状态文案。本地副本就绪后断线，编辑仍然有效，不能只说「断开」。 */
function statusLabel(status: ConnStatus, localReady: boolean, save: SaveState): string {
  if (status === "connected") {
    if (save === "saving") return "保存中…";
    if (save === "saved") return "已保存";
    if (save === "failed") return "保存失败，重试中";
    return "已同步";
  }
  if (status === "connecting") return "连接中…";
  return localReady ? "离线编辑中" : "连接断开";
}

/**
 * 编辑窗格：标题 + Tiptap + Yjs + Hocuspocus。
 */
export default function EditorPane({ nodeId, token, onTitleChange, onOpenNode, onPresenceChange }: Props) {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  // 「已保存」只停一会儿就退回「已同步」，否则状态条一直挂着一个常驻的确认，
  // 用户会以为那是连接状态的一部分
  const savedTimer = useRef<number | undefined>(undefined);
  const [localReady, setLocalReady] = useState(false);
  // 初值直接取缓存：点开的那一下侧栏本来就有标题，先画出来，
  // 后台请求回来再覆盖。为空才走「等请求」的老路
  const [nodeMeta, setNodeMeta] = useState<NodeMeta | null>(() => getCachedDocMeta(nodeId));
  const [titleLive, setTitleLive] = useState("");
  // 文档打不开的原因（服务端拒绝或读取失败）。为空时不显示错误面板
  const [loadError, setLoadError] = useState<string | null>(null);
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

  const onOpenNodeRef = useRef(onOpenNode);
  useEffect(() => { onOpenNodeRef.current = onOpenNode; }, [onOpenNode]);
  const traceRef = useRef<AuthorTraceOptions>({ selfId: "", agentIds: new Set() });
  const [traceVersion, setTraceVersion] = useState(0);
  // 边注要显示「谁写的」，所以除 id 之外还要名字；先存下来，取不到名字时退回 id 尾号
  const [authors, setAuthors] = useState<ReadonlyMap<string, GutterAuthor>>(new Map());
  // 页面选择器打开时的替换区间；null 表示关闭
  const [picker, setPicker] = useState<{ from: number; to: number } | null>(null);
  // 正文落库版号：反链面板据此刷新，不回读全文
  const [docVersion, setDocVersion] = useState(0);
  // 正文是否为空（只有空段落）：空文档时显示引导层
  const [docEmpty, setDocEmpty] = useState(true);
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
        setNodeMeta(data.node);
        setTitleLive(data.node.title);
        putCachedDocMeta(data.node);
      })
      .catch((e) => {
        // 缓存里有标题就继续用；否则报错
        if (!cached) setNodeMeta(null);
        setLoadError(`无法读取文档信息：${e instanceof Error ? e.message : String(e)}`);
      });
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
    const wsUrl = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/collab`;
    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: nodeId,
      document: ydoc,
      token,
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
      },
      // 服务端投影进库之后回一条 stateless 消息。载荷不是协议的一部分，
      // 解析失败就当没收到，不能让一条可选回执把连接搞挂
      onStateless({ payload }: { payload: string }) {
        let msg: { type?: string };
        try { msg = JSON.parse(payload); } catch { return; }
        if (msg.type !== "persisted" && msg.type !== "persist-failed") return;
        setSaveState(msg.type === "persisted" ? "saved" : "failed");
        window.clearTimeout(savedTimer.current);
        // 失败留在状态条上更久：这是需要用户注意的信息
        savedTimer.current = window.setTimeout(
          () => setSaveState((cur) => (cur === "failed" ? "failed" : "idle")),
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

    // 把 awareness 变化翻译成 PresenceEntry[]，回调给外层。外层据此更新侧栏的"Agent 在线"。
    const awareness = provider.awareness;
    const emitPresence = () => {
      if (!onPresenceChange || !awareness) return;
      const states = awareness.getStates();
      const entries: PresenceEntry[] = [];
      for (const state of states.values()) {
        const principalId = state["principalId"];
        const kind = state["kind"];
        const displayName = state["displayName"];
        const activity = state["activity"];
        if (typeof principalId === "string" && typeof displayName === "string") {
          entries.push({
            principalId,
            kind: kind === "agent" || kind === "service" || kind === "human" ? kind : "human",
            displayName,
            activity: activity === "editing" ? "editing" : "viewing",
          });
        }
      }
      onPresenceChange(entries);
    };
    if (awareness) awareness.on("change", emitPresence);

    // 本地事务发生时把 activity 升级为 editing；静置一段时间后回落到 viewing
    let editingTimer: number | null = null;
    const markEditing = () => {
      provider.setAwarenessField("activity", "editing");
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      editingTimer = window.setTimeout(() => {
        provider.setAwarenessField("activity", "viewing");
        editingTimer = null;
      }, 2000);
    };
    ydoc.on("update", markEditing);

    return () => {
      if (awareness) awareness.off("change", emitPresence);
      ydoc.off("update", markEditing);
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      provider.destroy();
    };
  }, [nodeId, token, ydoc, localReady, onPresenceChange]);

  const editor = useEditor({
    // 默认值会在渲染阶段就 new 出 editor 并挂一个游离 div，同时起一个 1ms 的
    // 定时器：若此时组件还没提交完就销毁它。按需加载下 chunk 解析把这段时间
    // 拉长，定时器先跑，view 被置空，随后挂载的 BlockHandle 读 editor.view
    // 就抛错并卸载整棵树。改成挂载后再创建，实例从出生起就是活的
    immediatelyRender: false,
    extensions: [
      ...synoExtensions(),
      // 行内链接 mark：BubbleToolbar 与 ⌘K 对话框都依赖它。
      // openOnClick=false：编辑态点链接应跳转内部页面引用（见 handleClick），
      // 而不是触发浏览器的默认「打开」行为
      Link.configure({ openOnClick: false, autolink: true }),
      // @ 提及：输入 @ 触发页面搜索，选择后插入可点击的 @页面名 标记
      Mention.configure({
        suggestion: mentionSuggestion,
        renderHTML({ node }) {
          return [
            "span",
            {
              class: "mention",
              "data-id": node.attrs.id,
            },
            // label 缺失（旧数据 / 无标题页）时不要拼出「@null」
            "@" + (node.attrs.label || "未命名页面"),
          ];
        },
      }),
      AuthorTrace.configure({ source: () => traceRef.current }),
      // 编辑戳：把「这块是谁最后改的」写进块属性，痕迹层与落库都依赖它
      EditStamp.configure({ selfId: () => traceRef.current.selfId }),
      collaborationField(ydoc),
      SlashMenu,
      NodeLink,
      // 顺序有意义：BlockSelection 在前，有块选区时优先接管方向键与 ⌥↑/↓
      BlockSelection,
      BlockShortcut,
    ],
    editorProps: {
      attributes: { class: "tiptap", spellcheck: "false" },
      handleClick(_view, _pos, event) {
        // 页面引用在编辑态就该跳走；外部链接仍是普通链接，
        // 编辑时点开新标签页会打断写作，所以只拦内部链接
        const anchor = (event.target as HTMLElement | null)?.closest("a");
        const id = nodeRefId(anchor?.getAttribute("href"));
        if (!id) return false;
        event.preventDefault();
        onOpenNodeRef.current?.(id);
        return true;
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
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed || traceVersion === 0) return;
    editor.view.dispatch(editor.state.tr.setMeta(AuthorTraceKey, true).setMeta("addToHistory", false));
  }, [editor, traceVersion]);

  // `[[` 或斜杠菜单打开页面选择器
  useEffect(() => {
    if (!editor) return;
    const onRequest = (r: PagePickerRequest) => setPicker(r);
    editor.on(PAGE_PICKER_EVENT, onRequest);
    return () => { editor.off(PAGE_PICKER_EVENT, onRequest); };
  }, [editor]);

  // 正文变化后记一个版号，反链面板据此刷新。
  // 编辑期间每次按键都算 update，所以这里只累加，真正的防抖在面板里做。
  // 顺带同步空文档状态：跟着同一个事件走，不另外挂一份监听
  useEffect(() => {
    if (!editor) return;
    const sync = () => {
      setDocVersion((v) => v + 1);
      setDocEmpty(editor.isEmpty);
    };
    editor.on("update", sync);
    // 远端合入、初始 Yjs 回灌不发 update，靠 transaction 也能覆盖；
    // 这里先按当前状态对齐一次，避免开已有文档时闪一下引导层
    setDocEmpty(editor.isEmpty);
    return () => { editor.off("update", sync); };
  }, [editor]);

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

  // 切换文档时清掉选择器
  useEffect(() => { setPicker(null); }, [nodeId]);

  useEffect(() => { return () => { ydoc.destroy(); }; }, [ydoc]);

  return (
    <>
      <div className={styles.wrap}>
        {nodeMeta && (
          <TitleEditor
            nodeId={nodeId}
            initialTitle={nodeMeta.title}
            token={token}
            onTitleChange={(t) => { setTitleLive(t); onTitleChange?.(t); }}
          />
        )}
        {loadError && (
          <div className={styles.loadError} role="alert">
            <strong>文档没有打开</strong>
            <span>{loadError}</span>
          </div>
        )}
        <div ref={bodyRef} className={styles.body}>
          <EditorContent editor={editor} />
          {editor && (
            <BubbleToolbar editor={editor} onLinkClick={() => setShowLinkDialog(true)} />
          )}
          {showLinkDialog && editor && (
            <LinkDialog editor={editor} onClose={() => setShowLinkDialog(false)} />
          )}
          {docEmpty && !loadError && editor && (
            <div className={styles.emptyGuide} aria-hidden>
              <div className={styles.emptyGuideIcon}>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </div>
              <div className={styles.emptyGuideText}>
                <p className={styles.emptyGuideTitle}>开始写点什么</p>
                <p className={styles.emptyGuideHint}>
                  输入 <kbd>/</kbd> 插入块类型，<kbd>[[</kbd> 引用其他页面；<kbd>⌘K</kbd> 检索全文
                </p>
              </div>
            </div>
          )}
          <BlockHandle editor={editor} containerRef={bodyRef} />
          <AuthorGutter
            editor={editor}
            containerRef={bodyRef}
            version={docVersion}
            selfId={traceRef.current.selfId}
            authors={authors}
          />
          <BacklinksPanel
            nodeId={nodeId}
            token={token}
            version={docVersion}
            onOpenNode={(id) => onOpenNodeRef.current?.(id)}
          />
        </div>
        {picker && editor && (
          <PagePicker
            token={token}
            spaceId={nodeMeta?.spaceId ?? null}
            range={picker}
            onPick={(node) => {
              insertNodeLink(editor, picker, node);
              setPicker(null);
            }}
            onClose={() => setPicker(null)}
          />
        )}
      </div>
      {/* 放在 .wrap 外：它按 .canvas 定位，浮在视口右下，不随正文滚走 */}
      <div className={styles.statusBar} aria-live="polite" aria-label="协作连接状态">
        <span
          className={styles.dot}
          data-status={saveState === "failed" && status === "connected" ? "error" : status}
          aria-hidden
        />
        <span>{loadError ? "无法打开" : statusLabel(status, localReady, saveState)}</span>
      </div>
    </>
  );
}
