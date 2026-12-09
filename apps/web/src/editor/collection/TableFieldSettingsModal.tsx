import { Button, IconButton } from "@syno/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { callOp } from "../../lib/api.ts";
import { XIcon } from "../../components/icons.tsx";
import styles from "./TableView.module.css";
import type { Field, FieldType, RollupFn } from "./RecordPeek.tsx";
import { TypeIcon } from "./PropertyCells.tsx";
import {
  ALL_FIELD_TYPES,
  DEFAULT_SELECT_OPTIONS,
  DEFAULT_STATUS_OPTIONS,
  FIELD_TYPE_LABEL,
  getPrimaryFieldId,
  normalizeOptions,
} from "./optionUtils.ts";

const ROLLUP_FN_LABELS: Record<RollupFn, string> = {
  count: "计数（关联记录数）",
  sum: "求和（数字字段）",
  avg: "平均值（数字字段）",
  min: "最小值（数字字段）",
  max: "最大值（数字字段）",
  checked: "已勾选数（勾选字段）",
  values: "拼接去重值（文本/选项/标题）",
};

function slugId(name: string, taken: Set<string>): string {
  const base = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24);
  const stem = /^[a-z]/.test(base) ? base : `f_${base || "field"}`;
  let id = stem;
  for (let n = 2; taken.has(id); n++) id = `${stem}_${n}`;
  return id;
}

/** 属性设置弹窗（全部视图共享，支持字段增删改、可见列切换、双向关联、唯一编号前缀与公式编辑） */
export function FieldSettingsModal({
  fields,
  focusFieldId,
  visibleFields,
  token,
  collectionId,
  onClose,
  onSaved,
}: {
  fields: Field[];
  focusFieldId?: string;
  /** 可选：当前视图的独立可见字段列表（不传则按 schema.hidden） */
  visibleFields?: string[];
  token: string;
  collectionId: string;
  onClose: () => void;
  onSaved: (fields: Field[], nextVisibleFields: string[]) => void;
}) {
  const visibleSetInit = useMemo(
    () => (visibleFields && visibleFields.length > 0 ? new Set(visibleFields) : null),
    [visibleFields],
  );
  const [draft, setDraft] = useState<Field[]>(() =>
    fields.map((f) => ({
      ...f,
      ...(visibleSetInit ? { hidden: !visibleSetInit.has(f.id) } : {}),
    })),
  );
  const [editing, setEditing] = useState<string | null>(focusFieldId ?? null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  const primaryFieldId = useMemo(() => getPrimaryFieldId(draft), [draft]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function patch(id: string, p: Partial<Field>) {
    setDraft((prev) => prev.map((f) => (f.id === id ? { ...f, ...p } : f)));
  }

  function addField() {
    const taken = new Set(draft.map((f) => f.id));
    const names = new Set(draft.map((f) => f.name));
    let name = "新属性";
    for (let n = 2; names.has(name); n++) name = `新属性 ${n}`;
    const id = slugId(name, taken);
    setDraft((prev) => [...prev, { id, name, type: "text" }]);
    setEditing(id);
  }

  async function save() {
    const names = draft.map((f) => f.name.trim());
    if (names.some((n) => n === "")) {
      setError("属性名不能为空");
      return;
    }
    if (new Set(names).size !== names.length) {
      setError("属性名不能重复");
      return;
    }
    for (const f of draft) {
      if (
        (f.type === "select" || f.type === "multiSelect" || f.type === "status") &&
        !(f.options && f.options.length > 0)
      ) {
        setError(`「${f.name}」是选项类型，至少要有一个选项`);
        return;
      }
      if (f.type === "formula" && !f.formula?.trim()) {
        setError(`「${f.name}」是公式字段，必须填写公式`);
        return;
      }
      if (f.type === "relation" && !f.relationTarget?.trim()) {
        setError(`「${f.name}」是关系字段，必须选择目标数据库`);
        return;
      }
      if (f.type === "rollup") {
        if (!f.rollupRelation?.trim()) {
          setError(`「${f.name}」是 Rollup 字段，必须选择关系字段`);
          return;
        }
        const rel = draft.find((x) => x.id === f.rollupRelation && x.type === "relation");
        if (!rel) {
          setError(`Rollup 字段「${f.name}」引用的关系字段不存在`);
          return;
        }
      }
    }
    setError(null);
    setSaving(true);
    try {
      const nextVisibleIds = draft
        .filter((f) => !f.hidden || f.id === primaryFieldId)
        .map((f) => f.id);
      const data = await callOp<{ fields: Field[] }>(
        "collection.updateSchema",
        {
          collectionId,
          fields: draft.map((f) => ({
            ...f,
            name: f.name.trim(),
            hidden: f.id === primaryFieldId ? undefined : f.hidden || undefined,
            sensitive: f.sensitive || undefined,
            bidirectional: f.type === "relation" && f.bidirectional ? true : undefined,
          })),
        },
        token,
      );
      onSaved(data.fields, nextVisibleIds);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存属性失败");
    } finally {
      setSaving(false);
    }
  }

  const visible = draft.filter((f) => !f.hidden || f.id === primaryFieldId);
  const protectedTip = "主标题列不可隐藏或删除";

  return (
    <div
      className={styles.backdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="属性设置"
        data-testid="field-settings-modal"
      >
        <header className={styles.dialogHead}>
          <h2>属性设置</h2>
          <IconButton size="sm" onClick={onClose} aria-label="关闭" type="button">
            <XIcon />
          </IconButton>
        </header>
        <ul className={styles.fieldList}>
          {draft.map((f) => {
            const isPrimary = f.id === primaryFieldId;
            return (
              <li
                key={f.id}
                className={f.hidden && !isPrimary ? styles.fieldHidden : undefined}
                data-field-row={f.id}
                data-primary={isPrimary ? "true" : undefined}
              >
                {editing === f.id ? (
                  <FieldEditor
                    field={f}
                    allFields={draft}
                    isPrimary={isPrimary}
                    token={token}
                    onChange={(p) => patch(f.id, p)}
                    onDone={() => setEditing(null)}
                  />
                ) : (
                  <div className={styles.fieldRow}>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      className={styles.fieldMain}
                      onClick={() => setEditing(f.id)}
                    >
                      <TypeIcon type={f.type} primary={isPrimary} className={styles.typeIcon} />
                      <span className={styles.fieldName}>{f.name}</span>
                      <span className={styles.fieldType}>{FIELD_TYPE_LABEL[f.type]}</span>
                      {isPrimary && <span className={styles.primaryBadge}>主标题</span>}
                      {f.sensitive && <span className={styles.sensitiveBadge}>敏感</span>}
                    </Button>
                    <IconButton
                      type="button"
                      size="sm"
                      aria-pressed={!f.hidden}
                      aria-label={f.hidden ? `显示「${f.name}」` : `隐藏「${f.name}」`}
                      data-testid={`field-hide-${f.id}`}
                      disabled={isPrimary || (!f.hidden && visible.length <= 1)}
                      title={
                        isPrimary
                          ? protectedTip
                          : !f.hidden && visible.length <= 1
                            ? "至少保留一个可见属性"
                            : undefined
                      }
                      onClick={() => {
                        if (!isPrimary) patch(f.id, { hidden: !f.hidden });
                      }}
                    >
                      {f.hidden ? "显示" : "隐藏"}
                    </IconButton>
                    {confirmDelete === f.id ? (
                      <span className={styles.confirmDel}>
                        不可恢复
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          onClick={() => {
                            setDraft((prev) => prev.filter((x) => x.id !== f.id));
                            setConfirmDelete(null);
                          }}
                        >
                          确认删除
                        </Button>
                        <IconButton type="button" size="sm" onClick={() => setConfirmDelete(null)}>
                          取消
                        </IconButton>
                      </span>
                    ) : (
                      <IconButton
                        type="button"
                        size="sm"
                        aria-label={`删除属性「${f.name}」`}
                        data-testid={`field-delete-${f.id}`}
                        disabled={isPrimary || draft.length <= 1}
                        title={
                          isPrimary
                            ? protectedTip
                            : draft.length <= 1
                              ? "至少保留一个属性"
                              : undefined
                        }
                        onClick={() => {
                          if (!isPrimary) setConfirmDelete(f.id);
                        }}
                      >
                        删除
                      </IconButton>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <footer className={styles.dialogFoot}>
          {error && (
            <p className={styles.dialogError} role="alert">
              {error}
            </p>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={addField}>
            ＋ 新增属性
          </Button>
          <span className={styles.spacer} />
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button type="button" variant="primary" size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? "保存中…" : "保存"}
          </Button>
        </footer>
      </div>
    </div>
  );
}

function FieldEditor({
  field,
  allFields,
  isPrimary,
  token,
  onChange,
  onDone,
}: {
  field: Field;
  allFields: Field[];
  isPrimary: boolean;
  token: string;
  onChange: (p: Partial<Field>) => void;
  onDone: () => void;
}) {
  const needsOptions =
    field.type === "select" || field.type === "multiSelect" || field.type === "status";
  const relationFields = allFields.filter((f) => f.type === "relation" && f.id !== field.id);
  const [collections, setCollections] = useState<Array<{ id: string; title: string }>>([]);
  const [targetFields, setTargetFields] = useState<Field[]>([]);

  const existingNormalized = useMemo(
    () => normalizeOptions(field.options, field.type === "status"),
    [field.options, field.type],
  );
  const [optText, setOptText] = useState(() => existingNormalized.map((o) => o.label).join("\n"));

  useEffect(() => {
    if (field.type !== "relation") return;
    let cancelled = false;
    callOp<{ nodes: Array<{ id: string; type: string; title: string }> }>(
      "node.list",
      { limit: 200 },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        setCollections(
          res.nodes
            .filter((n) => n.type === "collection")
            .map((n) => ({ id: n.id, title: n.title || "未命名数据库" })),
        );
      })
      .catch(() => {
        if (!cancelled) setCollections([]);
      });
    return () => {
      cancelled = true;
    };
  }, [field.type, token]);

  const selectedRel = relationFields.find((r) => r.id === field.rollupRelation);
  useEffect(() => {
    const targetColId = selectedRel?.relationTarget;
    if (field.type !== "rollup" || !targetColId) {
      setTargetFields([]);
      return;
    }
    let cancelled = false;
    callOp<{ fields: Field[] }>("collection.query", { collectionId: targetColId, limit: 1 }, token)
      .then((res) => {
        if (!cancelled) setTargetFields(res.fields ?? []);
      })
      .catch(() => {
        if (!cancelled) setTargetFields([]);
      });
    return () => {
      cancelled = true;
    };
  }, [field.type, selectedRel?.relationTarget, token]);

  function commitOptionsText(raw: string) {
    setOptText(raw);
    const lines = raw
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const prevByLabel = new Map(existingNormalized.map((o) => [o.label, o]));
    const next = lines.map((lbl) => prevByLabel.get(lbl) ?? lbl);
    onChange({ options: normalizeOptions(next, field.type === "status") });
  }

  return (
    <div className={styles.editor}>
      <label className={styles.editorLabel}>
        名称
        <input
          id={`field-editor-name-${field.id}`}
          name="fieldName"
          className={styles.editorInput}
          autoFocus
          value={field.name}
          maxLength={120}
          onChange={(e) => onChange({ name: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter") onDone();
          }}
        />
      </label>
      <label className={styles.editorLabel}>
        类型
        <select
          id={`field-editor-type-${field.id}`}
          name="fieldType"
          className={styles.select}
          value={field.type}
          disabled={isPrimary}
          title={isPrimary ? "主标题列固定为文本类型" : undefined}
          onChange={(e) => {
            const type = e.target.value as FieldType;
            const isOpt = type === "select" || type === "multiSelect";
            const isSt = type === "status";
            const defaultRel = type === "rollup" ? relationFields[0]?.id : undefined;
            const nextOpts = isSt
              ? DEFAULT_STATUS_OPTIONS
              : isOpt
                ? field.options && field.options.length > 0
                  ? normalizeOptions(field.options, false)
                  : DEFAULT_SELECT_OPTIONS
                : undefined;
            if (nextOpts) {
              setOptText(nextOpts.map((o) => o.label).join("\n"));
            }
            onChange({
              type,
              options: nextOpts,
              ...(type === "rollup"
                ? {
                    rollupRelation: field.rollupRelation ?? defaultRel,
                    rollupFn: field.rollupFn ?? "count",
                  }
                : {}),
            });
          }}
        >
          {ALL_FIELD_TYPES.map((t) => (
            <option key={t} value={t}>
              {FIELD_TYPE_LABEL[t]}
            </option>
          ))}
        </select>
      </label>
      {field.type === "formula" && (
        <label className={styles.editorLabel}>
          公式
          <input
            id={`field-editor-formula-${field.id}`}
            name="fieldFormula"
            className={styles.editorInput}
            value={field.formula ?? ""}
            placeholder='例如：prop("单价") * prop("数量")'
            onChange={(e) => onChange({ formula: e.target.value })}
          />
          <span className={styles.typeHint}>
            支持 prop("字段名/id")、&&/||/%、if/and/or/not、now/today/dateBetween/dateAdd/formatDate、length/lower/upper/contains/replace、round/floor/ceil/abs/min/max
          </span>
        </label>
      )}
      {field.type === "uniqueId" && (
        <label className={styles.editorLabel}>
          编号前缀
          <input
            id={`field-editor-prefix-${field.id}`}
            name="fieldUniqueIdPrefix"
            className={styles.editorInput}
            value={field.uniqueIdPrefix ?? "ID-"}
            maxLength={24}
            placeholder="例如：TASK-"
            onChange={(e) => onChange({ uniqueIdPrefix: e.target.value })}
          />
        </label>
      )}
      {field.type === "relation" && (
        <>
          <label className={styles.editorLabel}>
            目标数据库
            {collections.length > 0 ? (
              <select
                id={`field-editor-relation-${field.id}`}
                name="fieldRelationTarget"
                className={styles.select}
                value={field.relationTarget ?? ""}
                onChange={(e) => onChange({ relationTarget: e.target.value })}
              >
                <option value="">请选择目标数据库…</option>
                {collections.map((col) => (
                  <option key={col.id} value={col.id}>
                    {col.title}（{col.id.slice(-6)}）
                  </option>
                ))}
              </select>
            ) : (
              <input
                id={`field-editor-relation-id-${field.id}`}
                name="fieldRelationTarget"
                className={styles.editorInput}
                value={field.relationTarget ?? ""}
                placeholder="数据库节点 ID"
                onChange={(e) => onChange({ relationTarget: e.target.value })}
              />
            )}
          </label>
          <label className={styles.checkRow}>
            <input
              id={`field-editor-bidirectional-${field.id}`}
              name="fieldBidirectional"
              type="checkbox"
              checked={Boolean(field.bidirectional)}
              onChange={(e) => onChange({ bidirectional: e.target.checked || undefined })}
            />
            <span>双向关联（自动在目标数据库同步反向关联列）</span>
          </label>
        </>
      )}
      {field.type === "rollup" && (
        <>
          <label className={styles.editorLabel}>
            关系字段
            <select
              id={`field-editor-rollup-rel-${field.id}`}
              name="fieldRollupRelation"
              className={styles.select}
              value={field.rollupRelation ?? ""}
              onChange={(e) => onChange({ rollupRelation: e.target.value })}
            >
              <option value="">请选择本数据库的关系字段…</option>
              {relationFields.map((rf) => (
                <option key={rf.id} value={rf.id}>
                  {rf.name}
                </option>
              ))}
            </select>
          </label>
          <label className={styles.editorLabel}>
            目标字段
            <select
              id={`field-editor-rollup-target-${field.id}`}
              name="fieldRollupTargetField"
              className={styles.select}
              value={field.rollupTargetField ?? "title"}
              onChange={(e) => onChange({ rollupTargetField: e.target.value })}
            >
              <option value="title">记录标题</option>
              {targetFields.map((tf) => (
                <option key={tf.id} value={tf.id}>
                  {tf.name}（{FIELD_TYPE_LABEL[tf.type]}）
                </option>
              ))}
            </select>
          </label>
          <label className={styles.editorLabel}>
            汇总方式
            <select
              id={`field-editor-rollup-fn-${field.id}`}
              name="fieldRollupFn"
              className={styles.select}
              value={field.rollupFn ?? "count"}
              onChange={(e) => onChange({ rollupFn: e.target.value as RollupFn })}
            >
              {(Object.keys(ROLLUP_FN_LABELS) as RollupFn[]).map((fn) => (
                <option key={fn} value={fn}>
                  {ROLLUP_FN_LABELS[fn]}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {needsOptions && (
        <label className={styles.editorLabel}>
          选项（每行一个，已有选项颜色自动保留）
          <textarea
            id={`field-editor-options-${field.id}`}
            name="fieldOptions"
            className={styles.optionsBox}
            value={optText}
            onChange={(e) => commitOptionsText(e.target.value)}
          />
        </label>
      )}
      <label className={styles.checkRow}>
        <input
          id={`field-editor-sensitive-${field.id}`}
          name="fieldSensitive"
          type="checkbox"
          checked={Boolean(field.sensitive)}
          onChange={(e) => onChange({ sensitive: e.target.checked || undefined })}
        />
        <span>敏感字段（Agent 修改该列值或结构时需人工审批）</span>
      </label>
      <p className={styles.typeHint}>修改类型时，兼容的值会保留，不兼容的会清空。</p>
      <Button type="button" variant="ghost" size="sm" onClick={onDone}>
        完成
      </Button>
    </div>
  );
}
