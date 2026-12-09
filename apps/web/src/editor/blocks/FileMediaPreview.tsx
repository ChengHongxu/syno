/**
 * 附件行内媒体预览器（PDF / 音频 / 视频，按需懒加载，不增加 openDocJs 预算）。
 */
import { useEffect, useState } from "react";
import { authHeaders } from "../../lib/api.ts";
import styles from "./FileBlockView.module.css";

export type PreviewMediaKind = "pdf" | "audio" | "video";

export interface FileMediaPreviewProps {
  fileId: string;
  name: string;
  mimeType: string;
  mediaKind: PreviewMediaKind;
  token: string;
  onDownload: () => void;
}

export function FileMediaPreview({
  fileId,
  name,
  mimeType,
  mediaKind,
  token,
  onDownload,
}: FileMediaPreviewProps) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    const ctrl = new AbortController();

    setLoading(true);
    setError(null);
    setBlobUrl(null);

    const url = `/api/files/${encodeURIComponent(fileId)}`;
    fetch(url, {
      credentials: "include",
      headers: authHeaders(token),
      signal: ctrl.signal,
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(
            res.status === 404 ? "附件文件不存在或已删除" : `预览加载失败（HTTP ${res.status}）`,
          );
        }
        const raw = await res.blob();
        const typedBlob =
          mediaKind === "pdf" && raw.type !== "application/pdf"
            ? new Blob([raw], { type: "application/pdf" })
            : mimeType && (!raw.type || raw.type === "application/octet-stream")
              ? new Blob([raw], { type: mimeType })
              : raw;
        if (!active) return;
        objectUrl = URL.createObjectURL(typedBlob);
        setBlobUrl(objectUrl);
      })
      .catch((err) => {
        if (!active || ctrl.signal.aborted) return;
        setError(err instanceof Error ? err.message : "预览加载失败");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      ctrl.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [fileId, mimeType, mediaKind, token]);

  return (
    <div
      className={styles.previewPanel}
      data-block-interactive="true"
      data-testid="file-block-preview-panel"
      onMouseDown={(e) => e.stopPropagation()}
    >
      {loading && <div className={styles.previewState}>正在加载媒体预览…</div>}
      {error && (
        <div className={styles.previewError} role="alert">
          <span>{error}</span>
          <button type="button" className={styles.previewFallbackBtn} onClick={onDownload}>
            下载查看
          </button>
        </div>
      )}
      {!loading && !error && blobUrl && mediaKind === "pdf" && (
        <div className={styles.pdfWrap}>
          <iframe
            src={blobUrl}
            title={name || "PDF 预览"}
            sandbox=""
            className={styles.pdfFrame}
            data-testid="file-preview-pdf"
          />
          <div className={styles.pdfHint}>
            <span>若浏览器受限于沙盒策略未能直接展示 PDF，可点击右侧下载查看。</span>
            <button type="button" className={styles.previewFallbackBtn} onClick={onDownload}>
              下载 PDF
            </button>
          </div>
        </div>
      )}
      {!loading && !error && blobUrl && mediaKind === "audio" && (
        <audio
          controls
          preload="metadata"
          src={blobUrl}
          className={styles.audioPlayer}
          data-testid="file-preview-audio"
        >
          当前浏览器不支持音频内联播放，请下载查看。
        </audio>
      )}
      {!loading && !error && blobUrl && mediaKind === "video" && (
        <video
          controls
          preload="metadata"
          playsInline
          src={blobUrl}
          className={styles.videoPlayer}
          data-testid="file-preview-video"
        >
          当前浏览器不支持视频内联播放，请下载查看。
        </video>
      )}
    </div>
  );
}

export default FileMediaPreview;
