/**
 * 文件字段的单元格控件。表格和详情弹窗共用。
 *
 * 上传：`<input type=file>` → FileReader 转 base64 → file.upload → 把 id 追加进记录。
 * 下载：文件接口需要 Bearer，`<a href>` 带不了头，所以先 fetch 成 blob
 *       再点一个临时 blob URL。
 *
 * 值形状：服务端读出来是 [{ id, name, mime, size, url }]，写入时只取 id。
 */
import { useId, useRef, useState } from "react";
import { authHeaders, callOp } from "../../lib/api.ts";
import styles from "./FileCell.module.css";
import { XIcon } from "../../components/icons.tsx";

export interface FileRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
}

/** 服务端单次上传上限 4MB（解码后） */
const MAX_BYTES = 4 * 1024 * 1024;

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 从字段值里取出文件列表，兼容裸 id 数组 */
function toFileList(value: unknown): FileRef[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (v): v is FileRef => typeof v === "object" && v !== null && typeof (v as FileRef).id === "string",
  );
}

export function FileCell({
  value,
  token,
  onChange,
  onError,
  label,
}: {
  value: unknown;
  token: string;
  /** 保存新的 id 数组；返回 false 表示失败（此处仍会保留乐观值） */
  onChange: (ids: string[]) => unknown;
  onError: (msg: string | null) => void;
  label: string;
}) {
  const files = toFileList(value);
  const fileInputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function onPick(e: React.ChangeEvent<HTMLInputElement>) {
    const picked = [...(e.target.files ?? [])];
    e.target.value = ""; // 允许连续上传同一个文件
    if (picked.length === 0) return;

    setBusy(true);
    onError(null);
    try {
      const ids = files.map((f) => f.id);
      for (const f of picked) {
        if (f.size > MAX_BYTES) {
          onError(`「${f.name}」超过 ${MAX_BYTES / 1024 / 1024}MB，未上传`);
          continue;
        }
        const dataBase64 = await readBase64(f);
        const res = await callOp<{ file: FileRef }>(
          "file.upload",
          { name: f.name, mime: f.type || "application/octet-stream", dataBase64 },
          token,
        );
        if (!ids.includes(res.file.id)) ids.push(res.file.id);
      }
      await onChange(ids);
    } catch (err) {
      onError(err instanceof Error ? err.message : "上传失败");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.cell}>
      {files.map((f) => (
        <span key={f.id} className={styles.chip}>
          <button
            type="button"
            className={styles.chipName}
            title={`${f.name} · ${formatSize(f.size)}`}
            onClick={() => void downloadFile(f, token, onError)}
          >
            {f.name}
          </button>
          <button
            type="button"
            className={styles.chipRemove}
            aria-label={`移除「${f.name}」`}
            onClick={() => void onChange(files.filter((x) => x.id !== f.id).map((x) => x.id))}
          >
            <XIcon size={16} />
          </button>
        </span>
      ))}
      <button
        type="button"
        className={styles.addBtn}
        disabled={busy}
        onClick={() => inputRef.current?.click()}
        aria-label={`为「${label}」添加文件`}
      >
        {busy ? "上传中…" : files.length === 0 ? "+ 添加文件" : "+"}
      </button>
      <input
        id={fileInputId}
        name="fileUpload"
        ref={inputRef}
        type="file"
        multiple
        className={styles.hiddenInput}
        onChange={(e) => void onPick(e)}
        aria-hidden="true"
        tabIndex={-1}
      />
    </div>
  );
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result ?? "");
      resolve(s.slice(s.indexOf(",") + 1)); // 去掉 data:...;base64,
    };
    reader.onerror = () => reject(new Error(`读取「${file.name}」失败`));
    reader.readAsDataURL(file);
  });
}

/** 带鉴权取文件字节，再交给浏览器保存 */
export async function downloadFile(
  file: FileRef,
  token: string,
  onError: (msg: string | null) => void,
): Promise<void> {
  try {
    const res = await fetch(file.url, { credentials: "include", headers: authHeaders(token) });
    if (!res.ok) throw new Error(res.status === 404 ? "文件已不存在" : "下载失败");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 给浏览器一点时间发起下载再释放
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (e) {
    onError(e instanceof Error ? e.message : "下载失败");
  }
}
