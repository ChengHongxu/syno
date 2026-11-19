import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import { uploadImageFile, type ImagePickerRequest } from "./imageUpload.ts";
import styles from "./ImageInsertPopover.module.css";

interface Props {
  editor: Editor;
  token: string;
  request: ImagePickerRequest;
  onClose: () => void;
}

const POP_W = 340;
const POP_H = 220;

function computePosition(editor: Editor, req: ImagePickerRequest): React.CSSProperties {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = vw / 2 - POP_W / 2;
  let top = Math.min(200, vh / 3);

  if (req.anchorRect) {
    left = req.anchorRect.left;
    top = req.anchorRect.bottom + 8;
  } else if (!editor.isDestroyed) {
    try {
      const pos = Math.max(0, Math.min(req.from, editor.state.doc.content.size));
      const coords = editor.view.coordsAtPos(pos);
      left = coords.left;
      top = coords.bottom + 8;
    } catch {
      // 回落到视口居中偏上
    }
  }

  if (left + POP_W > vw - 12) left = vw - POP_W - 12;
  if (left < 12) left = 12;
  if (top + POP_H > vh - 12) top = Math.max(12, top - POP_H - 36);

  return { left, top };
}

export function ImageInsertPopover({ editor, token, request, onClose }: Props) {
  const [tab, setTab] = useState<"upload" | "link">("upload");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const popRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const urlInputRef = useRef<HTMLInputElement>(null);
  const posStyle = computePosition(editor, request);

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (!popRef.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  useEffect(() => {
    if (tab === "link") {
      window.requestAnimationFrame(() => urlInputRef.current?.focus());
    }
  }, [tab]);

  const applyImage = (attrs: { src: string; alt?: string }) => {
    if (editor.isDestroyed) {
      onClose();
      return;
    }
    if (typeof request.replacePos === "number") {
      const targetNode = editor.state.doc.nodeAt(request.replacePos);
      if (targetNode && targetNode.type.name === "image") {
        const tr = editor.state.tr.setNodeMarkup(request.replacePos, undefined, {
          ...targetNode.attrs,
          src: attrs.src,
          alt: attrs.alt ?? targetNode.attrs["alt"] ?? null,
        });
        editor.view.dispatch(tr);
        editor.view.focus();
        onClose();
        return;
      }
    }

    const from = Math.max(0, Math.min(request.from, editor.state.doc.content.size));
    const to = Math.max(from, Math.min(request.to, editor.state.doc.content.size));
    editor
      .chain()
      .focus()
      .insertContentAt(
        { from, to },
        {
          type: "image",
          attrs: {
            src: attrs.src,
            alt: attrs.alt ?? null,
            align: "center",
          },
        },
      )
      .run();
    onClose();
  };

  const handleFile = async (file: File) => {
    setError(null);
    setUploading(true);
    try {
      const uploaded = await uploadImageFile(file, token);
      applyImage({ src: uploaded.url, alt: uploaded.name });
    } catch (err) {
      setError(err instanceof Error ? err.message : "图片上传失败，请重试");
    } finally {
      setUploading(false);
    }
  };

  const submitUrl = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      setError("请输入图片链接地址");
      return;
    }
    if (!/^(https?:\/\/|\/api\/files\/)/i.test(trimmed)) {
      setError("仅支持 http:// 或 https:// 开头的图片链接");
      return;
    }
    setError(null);
    applyImage({ src: trimmed });
  };

  return createPortal(
    <div
      ref={popRef}
      className={styles.popover}
      style={posStyle}
      role="dialog"
      aria-label="插入图片"
      data-testid="image-insert-popover"
    >
      <div className={styles.tabs} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "upload"}
          className={styles.tab}
          data-active={tab === "upload" ? "true" : undefined}
          onClick={() => {
            setTab("upload");
            setError(null);
          }}
        >
          上传图片
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "link"}
          className={styles.tab}
          data-active={tab === "link" ? "true" : undefined}
          onClick={() => {
            setTab("link");
            setError(null);
          }}
        >
          嵌入链接
        </button>
      </div>

      <div className={styles.body}>
        {tab === "upload" ? (
          <div
            className={styles.dropzone}
            data-drag-over={dragOver ? "true" : undefined}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void handleFile(file);
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className={styles.fileInput}
              data-testid="image-upload-input"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void handleFile(file);
              }}
            />
            <button
              type="button"
              className={styles.uploadBtn}
              disabled={uploading}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploading ? "上传中…" : "选择图片文件"}
            </button>
            <p className={styles.hint}>或将图片拖拽至此处（最大 4MB）</p>
          </div>
        ) : (
          <form className={styles.linkForm} onSubmit={submitUrl}>
            <input
              ref={urlInputRef}
              type="url"
              className={styles.urlInput}
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (error) setError(null);
              }}
              placeholder="粘贴图片链接（https://…）"
              aria-label="图片链接地址"
              data-testid="image-url-input"
            />
            <button type="submit" className={styles.submitBtn}>
              嵌入图片
            </button>
          </form>
        )}

        {error && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
