import { useEffect, useState, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { AuthorTrace, AuthorTraceKey, synoExtensions, type AuthorTraceOptions } from "@syno/editor";
import { collaborationField } from "./collab-field.ts";
import { SlashMenu } from "./slash/SlashMenu.ts";
import TitleEditor from "./TitleEditor.tsx";
import BlockHandle from "./blocks/BlockHandle.tsx";
import { BlockShortcut } from "./blocks/BlockShortcut.ts";
import { BlockSelection } from "./blocks/BlockSelection.ts";
import { callOp, getPrincipalId } from "../lib/api.ts";
import { openLocalMirror, type LocalMirror } from "./offline.ts";
import styles from "./EditorPane.module.css";

type ConnStatus = "connecting" | "connected" | "error";

interface NodeMeta {
  id: string;
  title: string;
}

interface Props {
  nodeId: string;
  token: string;
  onTitleChange?: (title: string) => void;
}

/** 连接状态文案。本地副本就绪后断线，编辑仍然有效，不能只说「断开」。 */
function statusLabel(status: ConnStatus, localReady: boolean): string {
  if (status === "connected") return "已同步";
  if (status === "connecting") return "连接中…";
  return localReady ? "离线编辑中" : "连接断开";
}

/**
 * 编辑窗格：标题 + Tiptap + Yjs + Hocuspocus。
 */
export default function EditorPane({ nodeId, token, onTitleChange }: Props) {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [localReady, setLocalReady] = useState(false);
  const [nodeMeta, setNodeMeta] = useState<NodeMeta | null>(null);
  const [titleLive, setTitleLive] = useState("");
  // 文档打不开的原因（服务端拒绝或读取失败）。为空时不显示错误面板
  const [loadError, setLoadError] = useState<string | null>(null);
  // 作者痕迹要知道「谁是我、谁是 Agent」。取不到时 selfId 为空，插件不画任何标记。
  // 编辑器只建一次，插件经 ref 读取最新值；取到后发一个 meta 事务让它重算
  const traceRef = useRef<AuthorTraceOptions>({ selfId: "", agentIds: new Set() });
  const [traceVersion, setTraceVersion] = useState(0);

  useEffect(() => {
    Promise.all([
      getPrincipalId(token),
      callOp<{ principals: { id: string; kind: string }[] }>("principal.list", {}, token),
    ])
      .then(([selfId, data]) => {
        traceRef.current = {
          selfId,
          agentIds: new Set(data.principals.filter((p) => p.kind === "agent").map((p) => p.id)),
        };
        setTraceVersion((v) => v + 1);
      })
      .catch(() => {});
  }, [token]);

  // 拉节点元信息（标题）
  useEffect(() => {
    setNodeMeta(null);
    setLoadError(null);
    callOp<{ node: NodeMeta }>("node.get", { nodeId, includeDoc: false }, token)
      .then((data) => {
        setNodeMeta(data.node);
        setTitleLive(data.node.title);
      })
      .catch((e) => setLoadError(`无法读取文档信息：${e instanceof Error ? e.message : String(e)}`));
  }, [nodeId, token]);

  const [ydoc] = useState(() => new Y.Doc());
  const providerRef = useRef<HocuspocusProvider | null>(null);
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
        await mirror.whenSynced;
        if (!cancelled) setLocalReady(true);
      })
      .catch(() => {
        // 取不到主体时不阻塞编辑：本地镜像只是增强，不是前提
        if (!cancelled) setLocalReady(true);
      });

    return () => {
      cancelled = true;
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
      onConnect() { setStatus("connected"); },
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
    return () => { provider.destroy(); };
  }, [nodeId, token, ydoc, localReady]);

  const editor = useEditor({
    extensions: [
      ...synoExtensions(),
      AuthorTrace.configure({ source: () => traceRef.current }),
      collaborationField(ydoc),
      SlashMenu,
      // 顺序有意义：BlockSelection 在前，有块选区时优先接管方向键与 ⌥↑/↓
      BlockSelection,
      BlockShortcut,
    ],
    editorProps: {
      attributes: { class: "tiptap", spellcheck: "false" },
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed || traceVersion === 0) return;
    editor.view.dispatch(editor.state.tr.setMeta(AuthorTraceKey, true).setMeta("addToHistory", false));
  }, [editor, traceVersion]);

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
          <BlockHandle editor={editor} containerRef={bodyRef} />
        </div>
      </div>
      {/* 放在 .wrap 外：它按 .canvas 定位，浮在视口右下，不随正文滚走 */}
      <div className={styles.statusBar} aria-live="polite" aria-label="协作连接状态">
        <span className={styles.dot} data-status={status} aria-hidden />
        <span>{loadError ? "无法打开" : statusLabel(status, localReady)}</span>
      </div>
    </>
  );
}
