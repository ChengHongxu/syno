/**
 * 图片上传、鉴权拉取（/api/files/* → Blob ObjectURL 缓存）与内联插入事件。
 */
import type { Editor } from "@tiptap/core";
import { authHeaders, callOp } from "../../lib/api.ts";

export const IMAGE_PICKER_EVENT = "syno:image-picker";

export interface ImagePickerRequest {
  from: number;
  to: number;
  /** 若提供，则替换该位置的已有 image 节点而非新插 */
  replacePos?: number;
  /** 可选屏幕定位参考点（例如点「替换」按钮时传入） */
  anchorRect?: { left: number; top: number; bottom: number };
}

declare module "@tiptap/core" {
  interface EditorEvents {
    [IMAGE_PICKER_EVENT]: ImagePickerRequest;
  }
}

export function requestImagePicker(editor: Editor, req: ImagePickerRequest): void {
  editor.emit(IMAGE_PICKER_EVENT, req);
}

/** 单张图片上传上限 4MB（与服务端 file.upload 对齐） */
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export interface UploadedImage {
  id: string;
  url: string;
  name: string;
  mime: string;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片文件失败"));
    reader.onload = () => {
      const raw = String(reader.result ?? "");
      const idx = raw.indexOf(",");
      resolve(idx >= 0 ? raw.slice(idx + 1) : raw);
    };
    reader.readAsDataURL(file);
  });
}

export async function uploadImageFile(file: File, token: string): Promise<UploadedImage> {
  if (!file.type.startsWith("image/") && !/\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(file.name)) {
    throw new Error("仅支持上传图片格式文件（PNG / JPG / GIF / WebP / SVG）");
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片体积超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB 上限，请压缩后重试`);
  }
  const dataBase64 = await readAsBase64(file);
  const res = await callOp<{ file: UploadedImage }>(
    "file.upload",
    {
      name: file.name || "image.png",
      mime: file.type || "image/png",
      dataBase64,
    },
    token,
  );
  return res.file;
}

/* ── 运行时 token 上下文（供 ImageBlockView 读取，不污染 Tiptap schema） ── */

let activeToken = "";
const tokenListeners = new Set<() => void>();

export function updateImageRuntimeContext(next: { token: string }): void {
  if (activeToken === next.token) return;
  activeToken = next.token;
  for (const fn of tokenListeners) fn();
}

export function getImageRuntimeToken(): string {
  return activeToken;
}

export function subscribeImageRuntimeToken(fn: () => void): () => void {
  tokenListeners.add(fn);
  return () => {
    tokenListeners.delete(fn);
  };
}

/* ── /api/files/* 鉴权 Blob URL 引用计数缓存（防止重渲染闪烁且卸载回收内存） ── */

interface BlobCacheEntry {
  promise: Promise<string>;
  objectUrl: string | null;
  refs: number;
  revokeTimer: number | null;
}

const blobCache = new Map<string, BlobCacheEntry>();

function cacheKey(src: string, token: string): string {
  return `${src}::${token.slice(-12)}`;
}

export function isProtectedFileUrl(src: string): boolean {
  return src.startsWith("/api/files/");
}

export function acquireProtectedImageUrl(src: string, token: string): {
  promise: Promise<string>;
  release: () => void;
} {
  const key = cacheKey(src, token);
  let entry = blobCache.get(key);

  if (entry) {
    entry.refs += 1;
    if (entry.revokeTimer !== null) {
      window.clearTimeout(entry.revokeTimer);
      entry.revokeTimer = null;
    }
  } else {
    const newEntry: BlobCacheEntry = {
      promise: Promise.resolve(""),
      objectUrl: null,
      refs: 1,
      revokeTimer: null,
    };
    newEntry.promise = fetch(src, {
      credentials: "include",
      headers: authHeaders(token),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        newEntry.objectUrl = url;
        // 如果请求返回前所有消费者都已卸载，延迟后立即回收
        if (newEntry.refs <= 0) {
          URL.revokeObjectURL(url);
          newEntry.objectUrl = null;
          blobCache.delete(key);
        }
        return url;
      })
      .catch((err) => {
        blobCache.delete(key);
        throw err;
      });
    blobCache.set(key, newEntry);
    entry = newEntry;
  }

  let released = false;
  const targetEntry = entry;
  const release = () => {
    if (released) return;
    released = true;
    targetEntry.refs -= 1;
    if (targetEntry.refs <= 0) {
      // 留 8 秒宽限期，避免同一文档内重排/翻页重挂造成重复拉取闪烁
      targetEntry.revokeTimer = window.setTimeout(() => {
        if (targetEntry.refs <= 0) {
          if (targetEntry.objectUrl) {
            URL.revokeObjectURL(targetEntry.objectUrl);
            targetEntry.objectUrl = null;
          }
          blobCache.delete(key);
        }
      }, 8000);
    }
  };

  return { promise: entry.promise, release };
}
