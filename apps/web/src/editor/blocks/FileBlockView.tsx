import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { authHeaders, callOp } from "../../lib/api.ts";
import { getInlineDbContext, subscribeInlineDbContext } from "./inlineDatabaseRuntime.ts";
import { FileAttachIcon } from "../../components/icons.tsx";
import type { PreviewMediaKind } from "./FileMediaPreview.tsx";
import styles from "./FileBlockView.module.css";

const FileMediaPreview = lazy(() =>
  import("./FileMediaPreview.tsx").then((m) => ({ default: m.FileMediaPreview })),
);

const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "ogv", "m4v"]);

export function detectPreviewMediaKind(mimeType: string, name: string): PreviewMediaKind | null {
  const mime = mimeType.trim().toLowerCase();
  const ext = extFromName(name).toLowerCase();
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (mime.startsWith("audio/") || AUDIO_EXTS.has(ext)) return "audio";
  if (mime.startsWith("video/") || VIDEO_EXTS.has(ext)) return "video";
  return null;
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;

interface UploadedFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function extFromName(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx + 1).slice(0, 6);
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      const comma = raw.indexOf(",");
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.onerror = () => reject(new Error(`读取「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}

export function FileBlockView({
  node,
  getPos,
  updateAttributes,
  deleteNode,
  selected,
  editor,
}: NodeViewProps) {
  const fileId = typeof node.attrs["fileId"] === "string" ? node.attrs["fileId"] : "";
  const name = typeof node.attrs["name"] === "string" ? node.attrs["name"] : "";
  const size = typeof node.attrs["size"] === "number" ? node.attrs["size"] : 0;
  const mimeType = typeof node.attrs["mimeType"] === "string" ? node.attrs["mimeType"] : "";
  const caption = typeof node.attrs["caption"] === "string" ? node.attrs["caption"] : "";

  const [token, setToken] = useState(() => getInlineDbContext(editor).token);
  const [uploading, setUploading] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [captionDraft, setCaptionDraft] = useState(caption);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setPreviewOpen(false);
  }, [fileId]);

  useEffect(() => {
    setToken(getInlineDbContext(editor).token);
    return subscribeInlineDbContext(() => {
      setToken(getInlineDbContext(editor).token);
    });
  }, [editor]);

  useEffect(() => {
    setCaptionDraft(caption);
  }, [caption]);

  const handleUpload = async (file: File) => {
    if (!editor.isEditable) return;
    setError(null);
    if (file.size > MAX_FILE_BYTES) {
      setError(`文件体积超过 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限，请压缩后重试`);
      return;
    }
    setUploading(true);
    try {
      const dataBase64 = await readAsBase64(file);
      const res = await callOp<{ file: UploadedFile }>(
        "file.upload",
        {
          name: file.name || "attachment",
          mime: file.type || "application/octet-stream",
          dataBase64,
        },
        token,
      );
      updateAttributes({
        fileId: res.file.id,
        name: res.file.name,
        size: res.file.size,
        mimeType: res.file.mime,
      });
      window.requestAnimationFrame(() => {
        if (editor.isDestroyed) return;
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (typeof pos === "number") {
          const after = pos + node.nodeSize;
          const $after = editor.state.doc.resolve(Math.min(after, editor.state.doc.content.size));
          if (!$after.nodeAfter || !$after.nodeAfter.isTextblock) {
            editor.chain().focus().insertContentAt(after, { type: "paragraph" }).run();
          } else {
            editor.chain().focus().setTextSelection(after + 1).run();
          }
        }
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "文件上传失败");
    } finally {
      setUploading(false);
    }
  };

  const handleDownload = async () => {
    if (!fileId || downloading) return;
    setError(null);
    setDownloading(true);
    try {
      const url = `/api/files/${encodeURIComponent(fileId)}`;
      const res = await fetch(url, {
        credentials: "include",
        headers: authHeaders(token),
      });
      if (!res.ok) {
        throw new Error(res.status === 404 ? "附件文件不存在或已删除" : `下载失败（HTTP ${res.status}）`);
      }
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = name || "attachment";
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 10_000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "下载附件失败");
    } finally {
      setDownloading(false);
    }
  };

  const ext = extFromName(name);
  const mediaKind = fileId ? detectPreviewMediaKind(mimeType, name) : null;

  return (
    <NodeViewWrapper
      as="div"
      className={styles.wrap}
      data-type="file-block"
      data-testid="file-block"
      data-file-id={fileId}
      data-selected={selected ? "true" : undefined}
      contentEditable={false}
    >
      <input
        ref={inputRef}
        type="file"
        className={styles.hiddenInput}
        data-testid="file-block-input"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          if (picked) void handleUpload(picked);
        }}
      />

      {!fileId ? (
        <div
          className={styles.dropzone}
          data-drag-over={dragOver ? "true" : undefined}
          data-block-interactive="true"
          data-testid="file-block-dropzone"
          role="button"
          tabIndex={0}
          onClick={() => {
            if (editor.isEditable && !uploading) inputRef.current?.click();
          }}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === " ") && editor.isEditable && !uploading) {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            if (!editor.isEditable) return;
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            if (!editor.isEditable) return;
            e.preventDefault();
            e.stopPropagation();
            setDragOver(false);
            const dropped = e.dataTransfer?.files?.[0];
            if (dropped) void handleUpload(dropped);
          }}
        >
          <div className={styles.dropLeft}>
            <FileAttachIcon size={20} />
            <div className={styles.dropText}>
              <span className={styles.dropTitle}>
                {uploading ? "正在上传文件…" : "上传文件附件"}
              </span>
              <span className={styles.dropHint}>支持点击选择或拖拽上传（单文件上限 4MB）</span>
            </div>
          </div>
          <button
            type="button"
            className={styles.uploadBtn}
            disabled={uploading || !editor.isEditable}
            onClick={(e) => {
              e.stopPropagation();
              inputRef.current?.click();
            }}
          >
            {uploading ? "上传中…" : "选择文件"}
          </button>
        </div>
      ) : (
        <>
          <div
            className={styles.card}
            data-block-interactive="true"
            data-testid="file-block-card"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className={styles.fileMain}>
              <span className={styles.fileIconBox} aria-hidden>
                <FileAttachIcon size={16} />
              </span>
              <div className={styles.fileMeta}>
                <span className={styles.fileName} title={name || "未命名附件"}>
                  {name || "未命名附件"}
                </span>
                <span className={styles.fileSub}>
                  {ext && <span className={styles.extBadge}>{ext}</span>}
                  <span>{formatFileSize(size)}</span>
                  {mimeType && <span>· {mimeType}</span>}
                </span>
              </div>
            </div>

            <div className={styles.cardActions}>
              {mediaKind && (
                <button
                  type="button"
                  className={styles.previewBtn}
                  aria-expanded={previewOpen}
                  data-active={previewOpen ? "true" : undefined}
                  data-testid="file-block-preview-toggle"
                  onClick={() => setPreviewOpen((prev) => !prev)}
                >
                  {previewOpen ? "收起预览" : "预览"}
                </button>
              )}
              <button
                type="button"
                className={styles.downloadBtn}
                data-testid="file-block-download"
                disabled={downloading}
                onClick={() => void handleDownload()}
              >
                {downloading ? "下载中…" : "下载"}
              </button>
              {editor.isEditable && (
                <>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    disabled={uploading}
                    onClick={() => inputRef.current?.click()}
                  >
                    替换
                  </button>
                  <button
                    type="button"
                    className={`${styles.actionBtn} ${styles.actionDanger}`}
                    onClick={() => deleteNode()}
                  >
                    删除
                  </button>
                </>
              )}
            </div>
          </div>

          {previewOpen && mediaKind && (
            <Suspense fallback={<div className={styles.previewState}>正在加载媒体预览…</div>}>
              <FileMediaPreview
                fileId={fileId}
                name={name}
                mimeType={mimeType}
                mediaKind={mediaKind}
                token={token}
                onDownload={() => void handleDownload()}
              />
            </Suspense>
          )}

          {(editor.isEditable || caption) && (
            <input
              type="text"
              className={styles.captionInput}
              data-block-interactive="true"
              value={captionDraft}
              readOnly={!editor.isEditable}
              placeholder="添加附件说明…"
              aria-label="附件说明"
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => setCaptionDraft(e.target.value)}
              onBlur={() => {
                if (captionDraft !== caption) {
                  updateAttributes({ caption: captionDraft });
                }
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  e.preventDefault();
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }}
            />
          )}
        </>
      )}

      {error && (
        <div className={styles.errMsg} role="alert">
          {error}
        </div>
      )}
    </NodeViewWrapper>
  );
}
