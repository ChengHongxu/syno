/**
 * 斜杠命令 `/template` 触发的模板选择与变量插值弹层（按需懒加载）。
 * 支持「插入正文到当前光标」与「从模板新建子页面」两种模式。
 */
import { useEffect, useMemo, useState } from "react";
import type { Editor } from "@tiptap/core";
import { ModalShell } from "@syno/ui";
import { callOp } from "../../lib/api.ts";
import { XIcon } from "../../components/icons.tsx";
import styles from "./TemplateInsertModal.module.css";

interface TemplateVariable {
  name: string;
  label?: string;
  defaultValue?: string;
}

interface WorkspaceTemplate {
  id: string;
  name: string;
  description?: string;
  contentMd?: string;
  content_md?: string;
  variables?: Array<string | TemplateVariable>;
}

function normalizeVariables(
  rawVars: Array<string | TemplateVariable> | undefined,
  md: string,
): TemplateVariable[] {
  const map = new Map<string, TemplateVariable>();
  for (const item of rawVars ?? []) {
    if (typeof item === "string" && item.trim()) {
      map.set(item.trim(), { name: item.trim() });
    } else if (item && typeof item === "object" && typeof item.name === "string" && item.name.trim()) {
      map.set(item.name.trim(), item);
    }
  }
  const builtins = new Set(["date", "time", "author", "space", "title"]);
  for (const m of md.matchAll(/\{\{\s*([a-zA-Z0-9_.\u4e00-\u9fff-]+)\s*\}\}/g)) {
    const key = m[1]!;
    if (!builtins.has(key) && !map.has(key)) {
      map.set(key, { name: key });
    }
  }
  return [...map.values()];
}

function interpolateTemplate(md: string, values: Record<string, string>, title: string): string {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const timeStr = now.toTimeString().slice(0, 5);
  const full: Record<string, string> = {
    date: dateStr,
    time: timeStr,
    title: title || "无标题",
    ...values,
  };
  return md.replace(/\{\{\s*([a-zA-Z0-9_.\u4e00-\u9fff-]+)\s*\}\}/g, (_all, k: string) => {
    return full[k] ?? "";
  });
}

export interface TemplateInsertModalProps {
  editor: Editor;
  token: string;
  spaceId: string | null;
  parentNodeId: string;
  insertPos: number;
  onNodesChanged?: () => void;
  onOpenNode?: (nodeId: string) => void;
  onClose: () => void;
}

export default function TemplateInsertModal({
  editor,
  token,
  spaceId,
  parentNodeId,
  insertPos,
  onNodesChanged,
  onOpenNode,
  onClose,
}: TemplateInsertModalProps) {
  const [templates, setTemplates] = useState<WorkspaceTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [varValues, setVarValues] = useState<Record<string, string>>({});
  const [pageTitle, setPageTitle] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    callOp<{ templates?: WorkspaceTemplate[] }>(
      "template.list",
      spaceId ? { spaceId } : {},
      token,
    )
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res.templates) ? res.templates : [];
        setTemplates(list);
        if (list.length > 0) {
          setSelectedId(list[0]!.id);
          setPageTitle(list[0]!.name);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "加载模板列表失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token, spaceId]);

  const selected = useMemo(
    () => templates.find((t) => t.id === selectedId) ?? null,
    [templates, selectedId],
  );

  const selectedMd = selected?.contentMd ?? selected?.content_md ?? "";

  const vars = useMemo(
    () => (selected ? normalizeVariables(selected.variables, selectedMd) : []),
    [selected, selectedMd],
  );

  useEffect(() => {
    if (!selected) return;
    const defaults: Record<string, string> = {};
    for (const v of vars) {
      defaults[v.name] = v.defaultValue ?? "";
    }
    setVarValues(defaults);
    setPageTitle(selected.name);
  }, [selected, vars]);

  const renderedPreview = useMemo(
    () => (selected ? interpolateTemplate(selectedMd, varValues, pageTitle) : ""),
    [selected, selectedMd, varValues, pageTitle],
  );

  const handleInsertInline = async () => {
    if (!selected || busy || editor.isDestroyed) return;
    setBusy(true);
    setError(null);
    try {
      const [{ normalizeTree }, { markdownToInput, treeToDoc }] = await Promise.all([
        import("@syno/blocks"),
        import("@syno/editor"),
      ]);
      const inputBlocks = markdownToInput(renderedPreview);
      const tree = normalizeTree(inputBlocks, "human");
      const pmDoc = treeToDoc(tree, editor.state.schema);
      const pos = Math.max(0, Math.min(insertPos, editor.state.doc.content.size));
      editor
        .chain()
        .focus()
        .setTextSelection(pos)
        .insertContent(pmDoc.content ?? [{ type: "paragraph" }])
        .run();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "插入模板正文失败");
    } finally {
      setBusy(false);
    }
  };

  const handleInstantiatePage = async () => {
    if (!selected || !spaceId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await callOp<{ node?: { id: string } }>(
        "template.instantiate",
        {
          templateId: selected.id,
          spaceId,
          parentId: parentNodeId,
          title: pageTitle.trim() || selected.name,
          variables: varValues,
        },
        token,
      );
      onNodesChanged?.();
      onClose();
      if (res.node?.id) onOpenNode?.(res.node.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "从模板创建页面失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ModalShell open onClose={onClose} showCloseButton={false} aria-label="从模板插入">
      <div className={styles.modal} data-testid="template-insert-modal">
        <div className={styles.header}>
          <h2 className={styles.title}>从模板插入</h2>
          <button type="button" className={styles.ghostBtn} onClick={onClose} aria-label="关闭">
            <XIcon size={16} />
          </button>
        </div>

        <div className={styles.body}>
          {error && (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          )}

          {loading ? (
            <div className={styles.stateBox}>正在加载工作区模板…</div>
          ) : templates.length === 0 ? (
            <div className={styles.stateBox}>
              暂无可用模板。请前往「工作区设置 → 模板与 Prompt」创建页面模板。
            </div>
          ) : (
            <>
              <div className={styles.list}>
                {templates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    className={styles.tplCard}
                    data-active={selectedId === tpl.id ? "true" : undefined}
                    onClick={() => setSelectedId(tpl.id)}
                  >
                    <span className={styles.tplName}>{tpl.name}</span>
                    {tpl.description && <span className={styles.tplDesc}>{tpl.description}</span>}
                  </button>
                ))}
              </div>

              {selected && (
                <div className={styles.varsBox}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="tpl-page-title">
                      标题（用于 <code>{"{{title}}"}</code> 或新建子页标题）
                    </label>
                    <input
                      id="tpl-page-title"
                      type="text"
                      className={styles.input}
                      value={pageTitle}
                      onChange={(e) => setPageTitle(e.target.value)}
                    />
                  </div>
                  {vars.map((v) => (
                    <div key={v.name} className={styles.field}>
                      <label className={styles.label} htmlFor={`tpl-var-${v.name}`}>
                        变量 {v.label || v.name}
                      </label>
                      <input
                        id={`tpl-var-${v.name}`}
                        type="text"
                        className={styles.input}
                        value={varValues[v.name] ?? ""}
                        onChange={(e) =>
                          setVarValues((prev) => ({ ...prev, [v.name]: e.target.value }))
                        }
                        placeholder={`输入 ${v.name}…`}
                      />
                    </div>
                  ))}
                  <pre className={styles.preview}>{renderedPreview || "（模板正文为空）"}</pre>
                </div>
              )}
            </>
          )}
        </div>

        <div className={styles.footer}>
          <button type="button" className={styles.ghostBtn} onClick={onClose}>
            取消
          </button>
          {selected && spaceId && (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={busy}
              onClick={() => void handleInstantiatePage()}
            >
              新建子页面
            </button>
          )}
          {selected && (
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy}
              onClick={() => void handleInsertInline()}
            >
              {busy ? "插入中…" : "插入到当前文档"}
            </button>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
