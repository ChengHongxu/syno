import { useEffect, useState, useRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { Collaboration } from "@tiptap/extension-collaboration";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { synoExtensions } from "@syno/editor";
import { SlashMenu } from "./slash/SlashMenu.ts";
import styles from "./EditorPane.module.css";

type ConnStatus = "connecting" | "connected" | "error";

interface Props {
  nodeId: string;
  token: string;
}

/**
 * 编辑窗格：Tiptap + Yjs + Hocuspocus。
 *
 * 生命周期对齐 nodeId：
 * - 每次 nodeId 切换，用一个 `key` prop（由 Shell 传入）强制 React 卸载重建整个组件。
 *   这里内部统一管理 ydoc / provider / editor 三者的生命周期，确保它们
 *   始终指向同一个 Y.Doc，不会出现 provider 和 editor 拿到不同实例的情况。
 */
export default function EditorPane({ nodeId, token }: Props) {
  const [status, setStatus] = useState<ConnStatus>("connecting");

  // ydoc 和 provider 在 effect 里建立，存入 ref 供 editor useMemo 读取。
  // 用 useState 而非 useRef，让 editor 能在 doc 就绪后重新初始化。
  const [ydoc] = useState(() => new Y.Doc());
  const providerRef = useRef<HocuspocusProvider | null>(null);

  // 建立 Hocuspocus 连接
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

    return () => {
      provider.destroy();
    };
  }, [nodeId, token, ydoc]);

  // editor 只建一次（组件挂载时），Collaboration extension 绑定同一个 ydoc
  const editor = useEditor({
    extensions: [
      ...synoExtensions(),
      Collaboration.configure({ document: ydoc }),
      SlashMenu,
    ],
    editorProps: {
      attributes: { class: "tiptap", spellcheck: "false" },
    },
  });

  // 组件卸载时销毁 ydoc
  useEffect(() => {
    return () => { ydoc.destroy(); };
  }, [ydoc]);

  return (
    <div className={styles.wrap}>
      <EditorContent editor={editor} />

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
