import { useEffect, useState, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { Collaboration } from "@tiptap/extension-collaboration";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { synoExtensions } from "@syno/editor";
import { SlashMenu } from "./slash/SlashMenu.ts";
import TitleEditor from "./TitleEditor.tsx";
import BlockHandle from "./blocks/BlockHandle.tsx";
import { BlockShortcut } from "./blocks/BlockShortcut.ts";
import { callOp } from "../lib/api.ts";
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

/**
 * 编辑窗格：标题 + Tiptap + Yjs + Hocuspocus。
 */
export default function EditorPane({ nodeId, token, onTitleChange }: Props) {
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [nodeMeta, setNodeMeta] = useState<NodeMeta | null>(null);
  const [titleLive, setTitleLive] = useState("");

  // 拉节点元信息（标题）
  useEffect(() => {
    setNodeMeta(null);
    callOp<{ node: NodeMeta }>("node.get", { nodeId, includeDoc: false }, token)
      .then((data) => {
        setNodeMeta(data.node);
        setTitleLive(data.node.title);
      })
      .catch(() => {});
  }, [nodeId, token]);

  const [ydoc] = useState(() => new Y.Doc());
  const providerRef = useRef<HocuspocusProvider | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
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
    });
    providerRef.current = provider;
    return () => { provider.destroy(); };
  }, [nodeId, token, ydoc]);

  const editor = useEditor({
    extensions: [
      ...synoExtensions(),
      Collaboration.configure({ document: ydoc }),
      SlashMenu,
      BlockShortcut,
    ],
    editorProps: {
      attributes: { class: "tiptap", spellcheck: "false" },
    },
  });

  useEffect(() => { return () => { ydoc.destroy(); }; }, [ydoc]);

  return (
    <div className={styles.wrap}>
      {nodeMeta && (
        <TitleEditor
          nodeId={nodeId}
          initialTitle={nodeMeta.title}
          token={token}
          onTitleChange={(t) => { setTitleLive(t); onTitleChange?.(t); }}
        />
      )}
      <div ref={bodyRef} className={styles.body}>
        <EditorContent editor={editor} />
        <BlockHandle editor={editor} containerRef={bodyRef} />
      </div>

      <div className={styles.statusBar} aria-live="polite" aria-label="协作连接状态">
        <span className={styles.dot} data-status={status} aria-hidden />
        <span>
          {status === "connected" ? "已同步" : status === "connecting" ? "连接中…" : "连接断开"}
        </span>
      </div>
    </div>
  );
}
