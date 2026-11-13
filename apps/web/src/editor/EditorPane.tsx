import { useEffect, useState, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { synoExtensions } from "@syno/editor";
import styles from "./EditorPane.module.css";

type ConnStatus = "connecting" | "connected" | "error";

interface Props {
  nodeId: string;
  token: string;
}

/**
 * 编辑窗格：Tiptap + Yjs + Hocuspocus。
 *
 * 生命周期对齐 nodeId：每次切换文档，销毁旧的 provider + editor，
 * 重建新的，不试图复用——这样状态不会串台。
 */
export default function EditorPane({ nodeId, token }: Props) {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const ydocRef = useRef<Y.Doc | null>(null);
  const providerRef = useRef<HocuspocusProvider | null>(null);

  // 构造 Y.Doc + Provider（每次 nodeId 变化重建）
  const ydoc = useRef<Y.Doc>(new Y.Doc());
  if (!ydocRef.current) ydocRef.current = ydoc.current;

  useEffect(() => {
    const doc = new Y.Doc();
    ydocRef.current = doc;

    // Vite 代理把 /collab 转发到 ws://localhost:8787/collab
    const wsUrl = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/collab`;

    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: nodeId,
      document: doc,
      token,
      onStatus({ status: s }) {
        if (s === "connected") setStatus("connected");
        else if (s === "disconnected") setStatus("error");
      },
      onConnect() {
        setStatus("connected");
      },
      onDisconnect() {
        setStatus("error");
      },
    });

    providerRef.current = provider;
    setStatus("connecting");

    return () => {
      provider.destroy();
      doc.destroy();
    };
  }, [nodeId, token]);

  const editor = useEditor(
    {
      extensions: synoExtensions(),
      editorProps: {
        attributes: { class: "tiptap", spellcheck: "false" },
      },
      // y-prosemirror 通过 collaboration extension 绑定，
      // 这里先保持简单：editor 单机工作，Yjs 同步在 M1 后期通过
      // CollaborationExtension 接入，避免过早引入 awareness 依赖。
    },
    [],
  );

  return (
    <div className={styles.wrap}>
      <EditorContent editor={editor} />

      {/* 连接状态指示 */}
      <div className={styles.statusBar} aria-live="polite" aria-label="协作连接状态">
        <span className={styles.dot} data-status={status} aria-hidden />
        <span>
          {status === "connected"
            ? "已同步"
            : status === "connecting"
            ? "连接中…"
            : "连接断开"}
        </span>
      </div>
    </div>
  );
}
