import { Collaboration } from "@tiptap/extension-collaboration";
import * as Y from "yjs";
import { FRAGMENT } from "@syno/editor";

/**
 * 把协作扩展绑到与服务端约定的 fragment 上。
 *
 * 服务端（treeToYDoc）把块树写进名为 `content` 的 Y.XmlFragment，
 * 而 Collaboration 的默认字段名是 `default`。两端名字不一致时，
 * 客户端看到的永远是空文档，服务端投影回块树时也会把正文读成空 ——
 * 表现为「打开任何文档都只有标题」。字段名必须显式对齐，不能靠默认值。
 */
export function collaborationField(ydoc: Y.Doc) {
  return Collaboration.configure({ document: ydoc, field: FRAGMENT });
}
