/**
 * 编辑器斜杠命令 / 快捷键唤出的各类按需选择器与异步块创建器
 * （页面双链选择器、块引用/嵌入选择器、图片插入浮层、关联数据库选择器、子页面与内联数据库创建）。
 */
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { callOp } from "../lib/api.ts";
import {
  INLINE_DB_CREATE_EVENT,
  LINKED_DB_PICKER_EVENT,
  SUBPAGE_CREATE_EVENT,
  TEMPLATE_PICKER_EVENT,
  type InlineDbRangeRequest,
} from "./blocks/inlineDatabaseRuntime.ts";
import { IMAGE_PICKER_EVENT, type ImagePickerRequest } from "./blocks/imageUpload.ts";
import {
  BLOCK_PICKER_EVENT,
  PAGE_PICKER_EVENT,
  insertBlockRefLink,
  insertEmbedBlock,
  insertNodeLink,
  insertUncreatedNodeLink,
  type BlockPickerRequest,
  type PagePickerRequest,
} from "./nodelink/NodeLink.tsx";

const ImageInsertPopover = lazy(() =>
  import("./blocks/ImageInsertPopover.tsx").then((m) => ({ default: m.ImageInsertPopover })),
);
const LinkedDatabaseModal = lazy(() => import("./blocks/LinkedDatabaseModal.tsx"));
const PagePicker = lazy(() =>
  import("./nodelink/PagePicker.tsx").then((m) => ({ default: m.PagePicker })),
);
const BlockPicker = lazy(() =>
  import("./nodelink/BlockPicker.tsx").then((m) => ({ default: m.BlockPicker })),
);
const TemplateInsertModal = lazy(() => import("./blocks/TemplateInsertModal.tsx"));

export interface EditorPickersProps {
  editor: Editor | null;
  nodeId: string;
  spaceId: string | null;
  token: string;
  readOnly: boolean;
  onNodesChanged?: () => void;
  onOpenNode?: (nodeId: string) => void;
  onError: (msg: string) => void;
}

export function EditorPickers({
  editor,
  nodeId,
  spaceId,
  token,
  readOnly,
  onNodesChanged,
  onOpenNode,
  onError,
}: EditorPickersProps) {
  const [picker, setPicker] = useState<{ from: number; to: number } | null>(null);
  const [blockPicker, setBlockPicker] = useState<BlockPickerRequest | null>(null);
  const [imagePicker, setImagePicker] = useState<ImagePickerRequest | null>(null);
  const [linkedDbPicker, setLinkedDbPicker] = useState<InlineDbRangeRequest | null>(null);
  const [templatePicker, setTemplatePicker] = useState<InlineDbRangeRequest | null>(null);

  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const onNodesChangedRef = useRef(onNodesChanged);
  onNodesChangedRef.current = onNodesChanged;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    setPicker(null);
    setBlockPicker(null);
    setImagePicker(null);
    setLinkedDbPicker(null);
    setTemplatePicker(null);
  }, [nodeId]);

  useEffect(() => {
    if (!editor) return;
    const clearAll = () => {
      setPicker(null);
      setBlockPicker(null);
      setImagePicker(null);
      setLinkedDbPicker(null);
      setTemplatePicker(null);
    };
    const onPage = (r: PagePickerRequest) => {
      clearAll();
      setPicker(r);
    };
    const onBlock = (r: BlockPickerRequest) => {
      clearAll();
      setBlockPicker(r);
    };
    const onImage = (r: ImagePickerRequest) => {
      if (readOnlyRef.current) return;
      clearAll();
      setImagePicker(r);
    };
    const onLinkedDb = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      clearAll();
      setLinkedDbPicker(r);
    };
    const onCreateInlineDb = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      clearAll();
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
          onErrorRef.current(err instanceof Error ? err.message : "创建内联数据库失败");
        }
      })();
    };
    const onCreateSubpage = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      clearAll();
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
          onErrorRef.current(err instanceof Error ? err.message : "创建子页面失败");
        }
      })();
    };

    const onTemplatePicker = (r: InlineDbRangeRequest) => {
      if (readOnlyRef.current) return;
      clearAll();
      setTemplatePicker(r);
    };

    editor.on(PAGE_PICKER_EVENT, onPage);
    editor.on(BLOCK_PICKER_EVENT, onBlock);
    editor.on(IMAGE_PICKER_EVENT, onImage);
    editor.on(INLINE_DB_CREATE_EVENT, onCreateInlineDb);
    editor.on(LINKED_DB_PICKER_EVENT, onLinkedDb);
    editor.on(SUBPAGE_CREATE_EVENT, onCreateSubpage);
    editor.on(TEMPLATE_PICKER_EVENT, onTemplatePicker);
    return () => {
      editor.off(PAGE_PICKER_EVENT, onPage);
      editor.off(BLOCK_PICKER_EVENT, onBlock);
      editor.off(IMAGE_PICKER_EVENT, onImage);
      editor.off(INLINE_DB_CREATE_EVENT, onCreateInlineDb);
      editor.off(LINKED_DB_PICKER_EVENT, onLinkedDb);
      editor.off(SUBPAGE_CREATE_EVENT, onCreateSubpage);
      editor.off(TEMPLATE_PICKER_EVENT, onTemplatePicker);
    };
  }, [editor]);

  if (!editor) return null;

  const refocusEditor = () => {
    window.requestAnimationFrame(() => {
      if (!editor.isDestroyed) editor.commands.focus();
    });
  };

  return (
    <>
      {imagePicker && !readOnly && (
        <Suspense fallback={null}>
          <ImageInsertPopover
            editor={editor}
            token={token}
            request={imagePicker}
            onClose={() => {
              setImagePicker(null);
              refocusEditor();
            }}
          />
        </Suspense>
      )}
      {linkedDbPicker && !readOnly && (
        <Suspense fallback={null}>
          <LinkedDatabaseModal
            token={token}
            spaceId={spaceId}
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
              refocusEditor();
            }}
          />
        </Suspense>
      )}
      {picker && (
        <Suspense fallback={null}>
          <PagePicker
            token={token}
            spaceId={spaceId}
            range={picker}
            onCreatedNode={() => onNodesChangedRef.current?.()}
            onPick={(node) => {
              const targetRange = picker;
              setPicker(null);
              insertNodeLink(editor, targetRange, node);
              refocusEditor();
            }}
            onPickUncreated={(title) => {
              const targetRange = picker;
              setPicker(null);
              insertUncreatedNodeLink(editor, targetRange, title);
              refocusEditor();
            }}
            onClose={() => {
              setPicker(null);
              refocusEditor();
            }}
          />
        </Suspense>
      )}
      {blockPicker && (
        <Suspense fallback={null}>
          <BlockPicker
            token={token}
            spaceId={spaceId}
            defaultMode={blockPicker.mode}
            onPick={(hit, mode) => {
              const targetRange = blockPicker;
              setBlockPicker(null);
              if (mode === "embed") {
                insertEmbedBlock(editor, targetRange, { nodeId: hit.nodeId, blockId: hit.blockId });
              } else {
                insertBlockRefLink(editor, targetRange, hit);
              }
              refocusEditor();
            }}
            onClose={() => {
              setBlockPicker(null);
              refocusEditor();
            }}
          />
        </Suspense>
      )}
      {templatePicker && !readOnly && (
        <Suspense fallback={null}>
          <TemplateInsertModal
            editor={editor}
            token={token}
            spaceId={spaceId}
            parentNodeId={nodeId}
            insertPos={templatePicker.from}
            onNodesChanged={() => onNodesChangedRef.current?.()}
            onOpenNode={onOpenNode}
            onClose={() => {
              setTemplatePicker(null);
              refocusEditor();
            }}
          />
        </Suspense>
      )}
    </>
  );
}
