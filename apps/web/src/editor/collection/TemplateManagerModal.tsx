import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { RelationPicker } from "./RelationPicker.tsx";
import { extractDateStart, getOptionLabels, isReadOnlyField, NEW_RECORD_LABEL } from "./optionUtils.ts";
import styles from "./TemplateManagerModal.module.css";

export interface RecordTemplateItem {
  id: string;
  name: string;
  values: Record<string, unknown>;
  bodyMarkdown: string;
}

export function TemplateSplitButton({
  inline = false,
  collectionId,
  token,
  fields,
  templates,
  relationTitles,
  onTemplatesChange,
  onRecordCreated,
  onError,
}: {
  inline?: boolean;
  collectionId: string;
  token: string;
  fields: Field[];
  templates: RecordTemplateItem[];
  relationTitles?: Record<string, string>;
  onTemplatesChange: (next: RecordTemplateItem[]) => void;
  onRecordCreated: (rec: RecordRow, opts: { fromTemplate: boolean; relationTitles?: Record<string, string> }) => void;
  onError?: (msg: string | null) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menuOpen]);

  async function createRecord(templateId?: string) {
    if (creating) return;
    setCreating(true);
    setMenuOpen(false);
    try {
      const res = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.create",
        { collectionId, values: {}, ...(templateId ? { templateId } : {}) },
        token,
      );
      onError?.(null);
      onRecordCreated(res.record, {
        fromTemplate: Boolean(templateId),
        relationTitles: res.relationTitles,
      });
    } catch (e) {
      onError?.(e instanceof Error ? e.message : "新增记录失败");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div ref={wrapRef} className={styles.splitAnchor}>
      <div
        className={inline ? styles.splitWrapInline : styles.splitWrap}
        data-control-kind={inline ? undefined : "split-primary"}
      >
        <button
          type="button"
          className={inline ? styles.inlineCreate : styles.primaryBtn}
          disabled={creating}
          onClick={() => void createRecord()}
        >
          {NEW_RECORD_LABEL}
        </button>
        <button
          type="button"
          className={styles.caretBtn}
          data-control-kind="split-secondary"
          aria-label="从模板新建或管理模板"
          title="从模板新建或管理模板"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </button>
      </div>
      {menuOpen && (
        <div className={styles.menu} role="menu" aria-label="记录模板菜单">
          <div className={styles.menuSectionTitle}>从记录模板新建</div>
          {templates.length === 0 ? (
            <div className={styles.menuEmpty}>暂无保存的记录模板</div>
          ) : (
            templates.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                role="menuitem"
                className={styles.menuItem}
                onClick={() => void createRecord(tpl.id)}
              >
                <span className={styles.menuItemLabel}>
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                    <polyline points="14 2 14 8 20 8" />
                  </svg>
                  <span>{tpl.name}</span>
                </span>
              </button>
            ))
          )}
          <div className={styles.menuDivider} />
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={() => {
              setMenuOpen(false);
              setModalOpen(true);
            }}
          >
            <span>管理记录模板…</span>
          </button>
        </div>
      )}
      {modalOpen && (
        <TemplateManagerModal
          collectionId={collectionId}
          token={token}
          fields={fields}
          templates={templates}
          relationTitles={relationTitles}
          onTemplatesChange={onTemplatesChange}
          onClose={() => setModalOpen(false)}
        />
      )}
    </div>
  );
}

export function TemplateManagerModal({
  collectionId,
  token,
  fields,
  templates,
  relationTitles,
  onTemplatesChange,
  onClose,
}: {
  collectionId: string;
  token: string;
  fields: Field[];
  templates: RecordTemplateItem[];
  relationTitles?: Record<string, string>;
  onTemplatesChange: (next: RecordTemplateItem[]) => void;
  onClose: () => void;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(() => templates[0]?.id ?? null);
  const [name, setName] = useState(() => templates[0]?.name ?? "");
  const [values, setValues] = useState<Record<string, unknown>>(() => ({ ...(templates[0]?.values ?? {}) }));
  const [bodyMarkdown, setBodyMarkdown] = useState(() => templates[0]?.bodyMarkdown ?? "");
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const editableFields = fields.filter(
    (f) => !f.hidden && !isReadOnlyField(f.type) && f.type !== "file",
  );

  function selectTemplate(id: string | null, pool: RecordTemplateItem[] = templates) {
    setSelectedId(id);
    const cur = id ? pool.find((t) => t.id === id) : undefined;
    if (cur) {
      setName(cur.name);
      setValues({ ...cur.values });
      setBodyMarkdown(cur.bodyMarkdown ?? "");
    } else {
      setName("");
      setValues({});
      setBodyMarkdown("");
    }
    setStatus(null);
    setError(null);
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function saveTemplate() {
    if (!name.trim()) {
      setError("请填写模板名称");
      return;
    }
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      const cleanValues: Record<string, unknown> = {};
      for (const f of editableFields) {
        const raw = values[f.id];
        if (raw === undefined || raw === null || raw === "") continue;
        cleanValues[f.id] = raw;
      }
      const res = await callOp<{ template: RecordTemplateItem; templates: RecordTemplateItem[] }>(
        "collection.saveTemplate",
        {
          collectionId,
          ...(selectedId ? { id: selectedId } : {}),
          name: name.trim(),
          values: cleanValues,
          bodyMarkdown,
        },
        token,
      );
      onTemplatesChange(res.templates);
      setSelectedId(res.template.id);
      setStatus("已保存模板");
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存模板失败");
    } finally {
      setSaving(false);
    }
  }

  async function removeTemplate() {
    if (!selectedId) return;
    setSaving(true);
    setError(null);
    try {
      const res = await callOp<{ templates: RecordTemplateItem[] }>(
        "collection.deleteTemplate",
        { collectionId, templateId: selectedId },
        token,
      );
      onTemplatesChange(res.templates);
      selectTemplate(res.templates[0]?.id ?? null, res.templates);
      setStatus("已删除模板");
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除模板失败");
    } finally {
      setSaving(false);
    }
  }

  return createPortal(
    <div className={styles.overlay} onPointerDown={onClose} role="presentation">
      <div
        className={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-label="记录模板管理"
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className={styles.header}>
          <h2 className={styles.title}>记录模板管理</h2>
          <button type="button" className={styles.closeBtn} onClick={onClose} aria-label="关闭">
            ✕
          </button>
        </div>
        <div className={styles.body}>
          <div className={styles.sidebar}>
            <button
              type="button"
              className={styles.newTplBtn}
              onClick={() => selectTemplate(null)}
            >
              + 新建模板
            </button>
            {templates.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className={styles.tplItem}
                data-active={tpl.id === selectedId || undefined}
                onClick={() => selectTemplate(tpl.id)}
              >
                {tpl.name}
              </button>
            ))}
          </div>
          <div className={styles.editor}>
            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="tpl-name">模板名称</label>
              <input
                id="tpl-name"
                className={styles.input}
                placeholder="例如：缺陷排查单 / 迭代周会任务"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className={styles.fieldGroup}>
              <span className={styles.label}>预设字段默认值</span>
              <div className={styles.propsGrid}>
                {editableFields.map((f) => {
                  const val = values[f.id];
                  if (f.type === "checkbox") {
                    return (
                      <label key={f.id} className={styles.checkLabel}>
                        <input
                          type="checkbox"
                          checked={val === true}
                          onChange={(e) => setValues((prev) => ({ ...prev, [f.id]: e.target.checked }))}
                        />
                        <span>{f.name}</span>
                      </label>
                    );
                  }
                  if (f.type === "select" || f.type === "status") {
                    const labels = getOptionLabels(f.options);
                    return (
                      <label key={f.id} className={styles.fieldGroup}>
                        <span className={styles.label}>{f.name}</span>
                        <select
                          className={styles.select}
                          value={typeof val === "string" ? val : ""}
                          onChange={(e) => setValues((prev) => ({ ...prev, [f.id]: e.target.value || undefined }))}
                        >
                          <option value="">（不预设）</option>
                          {labels.map((opt) => (
                            <option key={opt} value={opt}>{opt}</option>
                          ))}
                        </select>
                      </label>
                    );
                  }
                  if (f.type === "date") {
                    const ymd = extractDateStart(val) ?? "";
                    return (
                      <label key={f.id} className={styles.fieldGroup}>
                        <span className={styles.label}>{f.name}</span>
                        <input
                          type="text"
                          placeholder="YYYY-MM-DD"
                          className={styles.input}
                          value={ymd}
                          onChange={(e) => setValues((prev) => ({ ...prev, [f.id]: e.target.value || undefined }))}
                        />
                      </label>
                    );
                  }
                  if (f.type === "number") {
                    return (
                      <label key={f.id} className={styles.fieldGroup}>
                        <span className={styles.label}>{f.name}</span>
                        <input
                          type="number"
                          className={styles.input}
                          value={val === undefined || val === null ? "" : String(val)}
                          onChange={(e) =>
                            setValues((prev) => ({
                              ...prev,
                              [f.id]: e.target.value === "" ? undefined : Number(e.target.value),
                            }))
                          }
                        />
                      </label>
                    );
                  }
                  if (f.type === "relation") {
                    return (
                      <div key={f.id} className={styles.fieldGroup}>
                        <span className={styles.label}>{f.name}</span>
                        <RelationPicker
                          label={`模板预设 ${f.name}`}
                          targetCollectionId={f.relationTarget}
                          value={val}
                          relationTitles={relationTitles}
                          placeholder="选择预设关联记录…"
                          token={token}
                          onChange={(next) => setValues((prev) => ({ ...prev, [f.id]: next ?? undefined }))}
                        />
                      </div>
                    );
                  }
                  return (
                    <label key={f.id} className={styles.fieldGroup}>
                      <span className={styles.label}>{f.name}</span>
                      <input
                        className={styles.input}
                        placeholder={`预设 ${f.name}…`}
                        value={typeof val === "string" ? val : Array.isArray(val) ? val.join(", ") : ""}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setValues((prev) => ({
                            ...prev,
                            [f.id]:
                              f.type === "multiSelect"
                                ? raw.split(",").map((s) => s.trim()).filter(Boolean)
                                : raw || undefined,
                          }));
                        }}
                      />
                    </label>
                  );
                })}
              </div>
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="tpl-body">预设记录正文（支持 Markdown）</label>
              <textarea
                id="tpl-body"
                className={styles.textarea}
                placeholder={"## 背景说明\n\n- [ ] 待确认事项 1\n- [ ] 待确认事项 2"}
                value={bodyMarkdown}
                onChange={(e) => setBodyMarkdown(e.target.value)}
              />
            </div>

            <div className={styles.actions}>
              <div>
                {selectedId && (
                  <button
                    type="button"
                    className={styles.deleteBtn}
                    disabled={saving}
                    onClick={() => void removeTemplate()}
                  >
                    删除此模板
                  </button>
                )}
              </div>
              <div className={styles.rightActions}>
                {status && <span className={styles.statusMsg}>{status}</span>}
                {error && <span className={styles.errorMsg}>{error}</span>}
                <button
                  type="button"
                  className={styles.saveBtn}
                  disabled={saving}
                  onClick={() => void saveTemplate()}
                >
                  {saving ? "保存中…" : "保存模板"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
