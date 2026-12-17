import { useEffect, useRef, useState } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import { authHeaders } from "../../lib/api.ts";
import { getInlineDbContext, subscribeInlineDbContext } from "./inlineDatabaseRuntime.ts";
import { ExternalLinkIcon } from "../../components/icons.tsx";
import { BookmarkIcon } from "../slash/slashIcons.tsx";
import styles from "./BookmarkBlockView.module.css";

interface BookmarkMetaResponse {
  url: string;
  title: string;
  description: string;
  favicon: string;
  image: string;
  fetched: boolean;
}

function normalizeUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProto);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function BookmarkBlockView({
  node,
  getPos,
  updateAttributes,
  deleteNode,
  selected,
  editor,
}: NodeViewProps) {
  const url = typeof node.attrs["url"] === "string" ? node.attrs["url"] : "";
  const title = typeof node.attrs["title"] === "string" ? node.attrs["title"] : "";
  const description = typeof node.attrs["description"] === "string" ? node.attrs["description"] : "";
  const favicon = typeof node.attrs["favicon"] === "string" ? node.attrs["favicon"] : "";
  const image = typeof node.attrs["image"] === "string" ? node.attrs["image"] : "";

  const [token, setToken] = useState(() => getInlineDbContext(editor).token);
  const [editing, setEditing] = useState(() => !url);
  const [draftUrl, setDraftUrl] = useState(url);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [faviconOk, setFaviconOk] = useState(true);
  const [imageOk, setImageOk] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setToken(getInlineDbContext(editor).token);
    return subscribeInlineDbContext(() => {
      setToken(getInlineDbContext(editor).token);
    });
  }, [editor]);

  useEffect(() => {
    setFaviconOk(true);
  }, [favicon]);

  useEffect(() => {
    setImageOk(true);
  }, [image]);

  useEffect(() => {
    if (editing && editor.isEditable) {
      window.requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
    }
  }, [editing, editor.isEditable]);

  const submitUrl = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const normalized = normalizeUrl(draftUrl);
    if (!normalized) {
      setError("请输入合法的 http:// 或 https:// 网址");
      return;
    }
    setError(null);
    setLoading(true);
    try {
      const res = await fetch(`/api/bookmark-meta?url=${encodeURIComponent(normalized)}`, {
        credentials: "include",
        headers: authHeaders(token),
      });
      if (!res.ok) {
        const host = new URL(normalized).hostname;
        updateAttributes({
          url: normalized,
          title: host,
          description: "",
          favicon: "",
          image: "",
        });
      } else {
        const meta = (await res.json()) as BookmarkMetaResponse;
        updateAttributes({
          url: meta.url || normalized,
          title: meta.title || new URL(normalized).hostname,
          description: meta.description || "",
          favicon: meta.favicon || "",
          image: meta.image || "",
        });
      }
      setEditing(false);
    } catch {
      const host = new URL(normalized).hostname;
      updateAttributes({
        url: normalized,
        title: host,
        description: "",
        favicon: "",
        image: "",
      });
      setEditing(false);
    } finally {
      setLoading(false);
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
        } else {
          editor.commands.focus();
        }
      });
    }
  };

  return (
    <NodeViewWrapper
      as="div"
      className={styles.wrap}
      data-type="bookmark"
      data-testid="bookmark-block"
      data-url={url}
      data-selected={selected ? "true" : undefined}
      contentEditable={false}
    >
      {editing || !url ? (
        <form
          className={styles.formCard}
          data-block-interactive="true"
          data-testid="bookmark-form"
          onSubmit={(e) => void submitUrl(e)}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <div className={styles.formRow}>
            <span className={styles.formIcon} aria-hidden>
              <BookmarkIcon size={16} />
            </span>
            <input
              ref={inputRef}
              type="text"
              className={styles.urlInput}
              data-testid="bookmark-url-input"
              value={draftUrl}
              disabled={loading || !editor.isEditable}
              onChange={(e) => {
                setDraftUrl(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                  e.preventDefault();
                  if (url) {
                    setDraftUrl(url);
                    setEditing(false);
                  } else {
                    deleteNode();
                  }
                }
              }}
              placeholder="粘贴网页链接（https://…），回车生成书签卡片"
              aria-label="书签网址"
            />
            <button
              type="submit"
              className={styles.submitBtn}
              data-testid="bookmark-submit"
              disabled={loading || !editor.isEditable}
            >
              {loading ? "获取中…" : "生成书签"}
            </button>
            {url && (
              <button
                type="button"
                className={styles.cancelBtn}
                onClick={() => {
                  setDraftUrl(url);
                  setEditing(false);
                }}
              >
                取消
              </button>
            )}
          </div>
          {error && <div className={styles.errMsg}>{error}</div>}
        </form>
      ) : (
        <>
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.card}
            data-testid="bookmark-card"
            data-block-interactive="true"
          >
            <div className={styles.cardBody}>
              <div className={styles.cardTitle}>{title || url}</div>
              {description && <div className={styles.cardDesc}>{description}</div>}
              <div className={styles.cardMeta}>
                {favicon && faviconOk ? (
                  <img
                    src={favicon}
                    alt=""
                    className={styles.favicon}
                    onError={() => setFaviconOk(false)}
                  />
                ) : (
                  <ExternalLinkIcon size={16} className={styles.formIcon} />
                )}
                <span className={styles.cardUrl}>{url}</span>
              </div>
            </div>
            {image && imageOk && (
              <div className={styles.coverBox}>
                <img
                  src={image}
                  alt=""
                  className={styles.coverImg}
                  onError={() => setImageOk(false)}
                />
              </div>
            )}
          </a>

          {editor.isEditable && (
            <div
              className={styles.actions}
              data-block-interactive="true"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => {
                  setDraftUrl(url);
                  setEditing(true);
                }}
              >
                编辑链接
              </button>
              <button
                type="button"
                className={`${styles.actionBtn} ${styles.actionDanger}`}
                onClick={() => deleteNode()}
              >
                删除
              </button>
            </div>
          )}
        </>
      )}
    </NodeViewWrapper>
  );
}
