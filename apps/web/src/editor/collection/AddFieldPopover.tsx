import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import { TypeIcon } from "./PropertyCells.tsx";
import type { Field, RollupFn } from "./RecordPeek.tsx";
import {
  DEFAULT_SELECT_OPTIONS,
  DEFAULT_STATUS_OPTIONS,
  FIELD_TYPE_LABEL,
  type FieldType,
} from "./optionUtils.ts";
import styles from "./AddFieldPopover.module.css";

const ORDERED_TYPES: FieldType[] = [
  "text",
  "number",
  "select",
  "multiSelect",
  "status",
  "date",
  "checkbox",
  "person",
  "url",
  "file",
  "relation",
  "rollup",
  "formula",
  "uniqueId",
  "createdTime",
  "createdBy",
  "lastEditedTime",
  "lastEditedBy",
];

const ROLLUP_FN_LABELS: Record<RollupFn, string> = {
  count: "计数（关联记录数）",
  sum: "求和（数字字段）",
  avg: "平均值（数字字段）",
  min: "最小值（数字字段）",
  max: "最大值（数字字段）",
  checked: "已勾选数（勾选字段）",
  values: "拼接去重值",
};

function slugFieldId(baseName: string, taken: Set<string>): string {
  const ascii = baseName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20);
  const stem = /^[a-z]/.test(ascii) ? ascii : `f_${ascii || "col"}`;
  let id = stem;
  for (let i = 2; taken.has(id); i++) id = `${stem}_${i}`;
  return id;
}

function uniqueFieldName(base: string, existing: readonly Field[]): string {
  const names = new Set(existing.map((f) => f.name));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base} ${i}`;
    if (!names.has(candidate)) return candidate;
  }
}

export function AddFieldPopover({
  anchor,
  fields,
  token,
  onCreateField,
  onClose,
}: {
  anchor: DOMRect;
  fields: Field[];
  token: string;
  onCreateField: (field: Field, startInlineRename: boolean) => Promise<void>;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [configType, setConfigType] = useState<"relation" | "rollup" | "formula" | null>(null);
  const [colName, setColName] = useState("");
  const [formula, setFormula] = useState("");
  const [relationTarget, setRelationTarget] = useState("");
  const [bidirectional, setBidirectional] = useState(false);
  const [rollupRelation, setRollupRelation] = useState("");
  const [rollupTargetField, setRollupTargetField] = useState("title");
  const [rollupFn, setRollupFn] = useState<RollupFn>("sum");
  const [collections, setCollections] = useState<Array<{ id: string; title: string }>>([]);
  const [targetFields, setTargetFields] = useState<Field[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const boxRef = useRef<HTMLDivElement>(null);
  const relationFields = useMemo(() => fields.filter((f) => f.type === "relation"), [fields]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  useEffect(() => {
    if (configType !== "relation") return;
    let cancelled = false;
    callOp<{ nodes: Array<{ id: string; type: string; title: string }> }>(
      "node.list",
      { limit: 200 },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        const cols = res.nodes
          .filter((n) => n.type === "collection")
          .map((n) => ({ id: n.id, title: n.title || "未命名数据库" }));
        setCollections(cols);
        setRelationTarget((cur) => cur || cols[0]?.id || "");
      })
      .catch(() => {
        if (!cancelled) setCollections([]);
      });
    return () => {
      cancelled = true;
    };
  }, [configType, token]);

  useEffect(() => {
    if (configType !== "rollup") return;
    const relId = rollupRelation || relationFields[0]?.id || "";
    if (!rollupRelation && relId) setRollupRelation(relId);
    const relField = relationFields.find((r) => r.id === relId);
    if (!relField?.relationTarget) {
      setTargetFields([]);
      return;
    }
    let cancelled = false;
    callOp<{ fields: Field[] }>(
      "collection.query",
      { collectionId: relField.relationTarget, limit: 1 },
      token,
    )
      .then((res) => {
        if (!cancelled) setTargetFields(res.fields ?? []);
      })
      .catch(() => {
        if (!cancelled) setTargetFields([]);
      });
    return () => {
      cancelled = true;
    };
  }, [configType, rollupRelation, relationFields, token]);

  const filteredTypes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return ORDERED_TYPES;
    return ORDERED_TYPES.filter(
      (t) => FIELD_TYPE_LABEL[t].toLowerCase().includes(q) || t.toLowerCase().includes(q),
    );
  }, [query]);

  async function pickType(type: FieldType) {
    if (busy) return;
    if (type === "relation" || type === "rollup" || type === "formula") {
      setConfigType(type);
      setColName(uniqueFieldName(FIELD_TYPE_LABEL[type], fields));
      setError(null);
      if (type === "rollup") {
        setRollupRelation(relationFields[0]?.id ?? "");
      }
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const taken = new Set(fields.map((f) => f.id));
      const id = slugFieldId(type, taken);
      const name = uniqueFieldName(FIELD_TYPE_LABEL[type], fields);
      const nextField: Field = {
        id,
        name,
        type,
        ...(type === "status" ? { options: DEFAULT_STATUS_OPTIONS } : {}),
        ...(type === "select" || type === "multiSelect" ? { options: DEFAULT_SELECT_OPTIONS } : {}),
      };
      await onCreateField(nextField, true);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建列失败");
    } finally {
      setBusy(false);
    }
  }

  async function submitConfigured() {
    if (!configType || busy) return;
    const name = colName.trim() || uniqueFieldName(FIELD_TYPE_LABEL[configType], fields);
    if (fields.some((f) => f.name === name)) {
      setError("列名不能重复");
      return;
    }
    if (configType === "formula" && !formula.trim()) {
      setError("请输入公式表达式");
      return;
    }
    if (configType === "relation" && !relationTarget.trim()) {
      setError("请选择目标数据库");
      return;
    }
    if (configType === "rollup" && !rollupRelation.trim()) {
      setError("请先在当前数据库中添加至少一个「关系」列");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const taken = new Set(fields.map((f) => f.id));
      const id = slugFieldId(configType, taken);
      const nextField: Field =
        configType === "formula"
          ? { id, name, type: "formula", formula: formula.trim() }
          : configType === "relation"
            ? {
                id,
                name,
                type: "relation",
                relationTarget: relationTarget.trim(),
                ...(bidirectional ? { bidirectional: true } : {}),
              }
            : {
                id,
                name,
                type: "rollup",
                rollupRelation,
                rollupTargetField,
                rollupFn,
              };
      await onCreateField(nextField, false);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建列失败");
    } finally {
      setBusy(false);
    }
  }

  const width = configType ? 286 : 244;
  const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
  const top = Math.min(anchor.bottom + 4, window.innerHeight - 360);

  return createPortal(
    <div
      ref={boxRef}
      className={styles.popover}
      style={{ left, top: Math.max(8, top), width }}
      role="dialog"
      aria-label="添加字段"
      data-testid="add-field-popover"
    >
      {configType === null ? (
        <>
          <div className={styles.headerRow}>
            <span className={styles.title}>新建属性</span>
          </div>
          <div className={styles.searchWrap}>
            <input
              type="text"
              className={styles.searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索类型…"
              aria-label="搜索属性类型"
              autoFocus
            />
          </div>
          {error && <p className={styles.error}>{error}</p>}
          <div className={styles.typeList} role="menu" aria-label="字段类型列表">
            {filteredTypes.map((type) => (
              <button
                key={type}
                type="button"
                role="menuitem"
                className={styles.typeItem}
                data-field-type={type}
                disabled={busy}
                onClick={() => void pickType(type)}
              >
                <TypeIcon type={type} className={styles.typeIcon} />
                <span className={styles.typeName}>{FIELD_TYPE_LABEL[type]}</span>
              </button>
            ))}
          </div>
        </>
      ) : (
        <div className={styles.configPanel}>
          <div className={styles.configHead}>
            <button
              type="button"
              className={styles.backBtn}
              onClick={() => {
                setConfigType(null);
                setError(null);
              }}
            >
              ← 返回
            </button>
            <span className={styles.title}>配置{FIELD_TYPE_LABEL[configType]}</span>
          </div>
          <label className={styles.fieldLabel}>
            列名
            <input
              type="text"
              className={styles.input}
              value={colName}
              onChange={(e) => setColName(e.target.value)}
              autoFocus
            />
          </label>
          {configType === "formula" && (
            <label className={styles.fieldLabel}>
              公式表达式
              <input
                type="text"
                className={styles.input}
                value={formula}
                onChange={(e) => setFormula(e.target.value)}
                placeholder='例如 prop("number") * 2'
              />
            </label>
          )}
          {configType === "relation" && (
            <>
              <label className={styles.fieldLabel}>
                目标数据库
                <select
                  className={styles.select}
                  value={relationTarget}
                  onChange={(e) => setRelationTarget(e.target.value)}
                >
                  <option value="">请选择目标数据库…</option>
                  {collections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.fieldLabel}>
                <input
                  type="checkbox"
                  checked={bidirectional}
                  onChange={(e) => setBidirectional(e.target.checked)}
                />{" "}
                开启双向关联（在目标数据库自动同步反向关系列）
              </label>
            </>
          )}
          {configType === "rollup" && (
            <>
              <label className={styles.fieldLabel}>
                关联列
                <select
                  className={styles.select}
                  value={rollupRelation}
                  onChange={(e) => setRollupRelation(e.target.value)}
                >
                  <option value="">请选择关系列…</option>
                  {relationFields.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.fieldLabel}>
                目标字段
                <select
                  className={styles.select}
                  value={rollupTargetField}
                  onChange={(e) => setRollupTargetField(e.target.value)}
                >
                  <option value="title">记录标题</option>
                  {targetFields.map((tf) => (
                    <option key={tf.id} value={tf.id}>
                      {tf.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.fieldLabel}>
                汇总方式
                <select
                  className={styles.select}
                  value={rollupFn}
                  onChange={(e) => setRollupFn(e.target.value as RollupFn)}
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
          {error && <p className={styles.error}>{error}</p>}
          <div className={styles.configFooter}>
            <button type="button" className={styles.cancelBtn} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy}
              onClick={() => void submitConfigured()}
            >
              {busy ? "创建中…" : "创建列"}
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}

/* ------------------------------ 表头单列操作菜单 ------------------------------ */

export function ColumnMenuPopover({
  anchor,
  field,
  isPrimary,
  canGroup,
  isGroupedByThis,
  onRename,
  onSortAsc,
  onSortDesc,
  onGroupBy,
  onEditField,
  onHide,
  onDelete,
  onClose,
}: {
  anchor: DOMRect;
  field: Field;
  isPrimary: boolean;
  canGroup: boolean;
  isGroupedByThis: boolean;
  onRename: () => void;
  onSortAsc: () => void;
  onSortDesc: () => void;
  onGroupBy: () => void;
  onEditField: () => void;
  onHide: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!boxRef.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  const width = 200;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  const top = Math.min(anchor.bottom + 4, window.innerHeight - 280);
  const protectedTip = "主标题列不可隐藏或删除";

  return createPortal(
    <div
      ref={boxRef}
      className={styles.popover}
      style={{ left, top: Math.max(8, top), width }}
      role="menu"
      aria-label={`「${field.name}」列菜单`}
      data-testid="column-menu-popover"
    >
      <div className={styles.colMenuHead}>
        <TypeIcon type={field.type} primary={isPrimary} className={styles.typeIcon} />
        <span className={styles.colMenuTitle}>{field.name}</span>
      </div>
      <div className={styles.menuGroup}>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          onClick={() => {
            onRename();
            onClose();
          }}
        >
          重命名列
        </button>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          onClick={() => {
            onEditField();
            onClose();
          }}
        >
          编辑属性…
        </button>
      </div>
      <div className={styles.divider} />
      <div className={styles.menuGroup}>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          onClick={() => {
            onSortAsc();
            onClose();
          }}
        >
          升序排列 ↑
        </button>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          onClick={() => {
            onSortDesc();
            onClose();
          }}
        >
          降序排列 ↓
        </button>
        {canGroup && (
          <button
            type="button"
            role="menuitem"
            className={styles.menuItem}
            onClick={() => {
              onGroupBy();
              onClose();
            }}
          >
            {isGroupedByThis ? "取消按此列分组" : "按此列分组"}
          </button>
        )}
      </div>
      <div className={styles.divider} />
      <div className={styles.menuGroup}>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          disabled={isPrimary}
          title={isPrimary ? protectedTip : undefined}
          onClick={() => {
            onHide();
            onClose();
          }}
        >
          隐藏列
        </button>
        <button
          type="button"
          role="menuitem"
          className={`${styles.menuItem} ${styles.dangerItem}`}
          disabled={isPrimary}
          title={isPrimary ? protectedTip : undefined}
          onClick={() => {
            onDelete();
            onClose();
          }}
        >
          删除列
        </button>
      </div>
    </div>,
    document.body,
  );
}
