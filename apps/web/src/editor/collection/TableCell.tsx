import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { callOp } from "../../lib/api.ts";
import styles from "./TableView.module.css";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { UrlOpen } from "./UrlOpen.tsx";
import { FileCell } from "./FileCell.tsx";
import { RelationPicker } from "./RelationPicker.tsx";
import { DateValue, FormulaCellValue, OptionValue, formatDate } from "./PropertyCells.tsx";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { DEFAULT_STATUS_OPTIONS, type NormalizedOption } from "./optionUtils.ts";

export interface CollectionPrincipal {
  id: string;
  handle: string;
  displayName: string;
  kind?: string;
}

const AVATAR_TONES = ["blue", "teal", "purple", "orange", "green", "pink", "brown", "yellow"] as const;

export function matchPrincipal(
  raw: string,
  principals: readonly CollectionPrincipal[],
): CollectionPrincipal | undefined {
  const key = raw.trim();
  if (!key) return undefined;
  const lower = key.toLowerCase();
  return principals.find(
    (p) =>
      p.id === key ||
      p.handle === key ||
      p.displayName === key ||
      p.handle.toLowerCase() === lower ||
      p.displayName.toLowerCase() === lower,
  );
}

function personInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0] ?? "?";
  return first.toUpperCase();
}

function avatarTone(key: string, kind?: string): string {
  if (kind === "agent") return "agent";
  let h = 0;
  for (let i = 0; i < key.length; i++) {
    h = (h * 31 + key.charCodeAt(i)) >>> 0;
  }
  return AVATAR_TONES[h % AVATAR_TONES.length]!;
}

export function TableCell({
  field,
  isPrimary,
  row,
  principals,
  relationTitles,
  onRelationTitles,
  onUpdateFieldOptions,
  token,
  onSaved,
  onError,
}: {
  field: Field;
  isPrimary: boolean;
  row: RecordRow;
  principals: CollectionPrincipal[];
  relationTitles: Record<string, string>;
  onRelationTitles: (extra?: Record<string, string>) => void;
  onUpdateFieldOptions: (fieldId: string, next: NormalizedOption[]) => Promise<void>;
  token: string;
  onSaved: (r: RecordRow) => void;
  onError: (msg: string | null) => void;
}) {
  const raw = row.props[field.id];

  async function save(value: unknown): Promise<boolean> {
    try {
      const data = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
        "record.update",
        { recordId: row.id, values: { [field.id]: value } },
        token,
      );
      onRelationTitles(data.relationTitles);
      onSaved(data.record);
      onError(null);
      return true;
    } catch (e) {
      onError(e instanceof Error ? e.message : "保存失败");
      return false;
    }
  }

  const cellInputId = `cell-${row.id}-${field.id}`;
  const cellInputName = `cell-${field.id}`;

  if (isPrimary && field.type === "text") {
    return (
      <div className={styles.primaryCellInner}>
        <DocPageIcon className={styles.docIcon} />
        <TextCell
          id={cellInputId}
          name={cellInputName}
          initial={typeof raw === "string" ? raw : ""}
          placeholder={UNTITLED_PAGE_LABEL}
          onCommit={(v) => save(v)}
          label={field.name}
        />
      </div>
    );
  }

  switch (field.type) {
    case "checkbox":
      return (
        <input
          id={cellInputId}
          name={cellInputName}
          type="checkbox"
          className={styles.check}
          checked={raw === true}
          onChange={(e) => void save(e.target.checked)}
          aria-label={field.name}
        />
      );

    case "status":
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? DEFAULT_STATUS_OPTIONS}
          selected={typeof raw === "string" && raw !== "" ? [raw] : []}
          multi={false}
          isStatus
          onChange={(next) => save(next[0] ?? "")}
          onUpdateOptions={(next) => onUpdateFieldOptions(field.id, next)}
        />
      );

    case "select":
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? []}
          selected={typeof raw === "string" && raw !== "" ? [raw] : []}
          multi={false}
          onChange={(next) => save(next[0] ?? "")}
          onUpdateOptions={(next) => onUpdateFieldOptions(field.id, next)}
        />
      );

    case "multiSelect":
      return (
        <OptionValue
          label={field.name}
          options={field.options ?? []}
          selected={Array.isArray(raw) ? raw.map(String) : []}
          multi
          onChange={(next) => save(next)}
          onUpdateOptions={(next) => onUpdateFieldOptions(field.id, next)}
        />
      );

    case "date":
      return <DateValue value={raw} label={field.name} onSave={(v) => save(v)} />;

    case "number":
      return (
        <TextCell
          id={cellInputId}
          name={cellInputName}
          initial={raw === undefined || raw === null ? "" : String(raw)}
          type="number"
          onCommit={(v) => save(v === "" ? null : Number(v))}
          label={field.name}
        />
      );

    case "url": {
      const href = typeof raw === "string" ? raw : "";
      return (
        <div className={styles.urlCell}>
          <TextCell
            id={cellInputId}
            name={cellInputName}
            initial={href}
            type="url"
            onCommit={(v) => save(v)}
            label={field.name}
          />
          <UrlOpen value={href} />
        </div>
      );
    }

    case "file":
      return (
        <div className={styles.fileCellWrap}>
          <FileCell
            label={field.name}
            value={raw}
            token={token}
            onChange={(next) => save(next)}
            onError={onError}
          />
        </div>
      );

    case "formula":
    case "rollup":
      return (
        <FormulaCellValue
          value={raw}
          error={row._formulaErrors?.[field.id]}
          label={field.name}
          className={styles.formulaCell}
        />
      );

    case "createdTime":
    case "lastEditedTime":
      return (
        <span className={styles.formulaCell} aria-label={field.name}>
          {formatDate(raw)}
        </span>
      );

    case "createdBy":
    case "lastEditedBy": {
      const rawStr = typeof raw === "string" ? raw.trim() : "";
      const matched = rawStr ? matchPrincipal(rawStr, principals) : undefined;
      const displayLabel = matched ? matched.displayName || matched.handle || rawStr : rawStr;
      const tone = displayLabel ? avatarTone(matched?.id ?? displayLabel, matched?.kind) : "blue";
      return displayLabel ? (
        <span className={styles.personChip} aria-label={`${field.name}：${displayLabel}`}>
          <span className={styles.personAvatar} data-tone={tone} aria-hidden="true">
            {personInitial(displayLabel)}
          </span>
          <span className={styles.personName}>{displayLabel}</span>
        </span>
      ) : (
        <span className={styles.formulaCell} aria-label={field.name} />
      );
    }

    case "uniqueId":
      return (
        <span className={styles.formulaCell} aria-label={field.name}>
          {typeof raw === "string" || typeof raw === "number" ? String(raw) : ""}
        </span>
      );

    case "person":
      return (
        <PersonCell
          inputId={`${cellInputId}-search`}
          inputName={cellInputName}
          value={typeof raw === "string" ? raw : ""}
          label={field.name}
          principals={principals}
          onSave={(next) => save(next)}
        />
      );

    case "relation":
      return (
        <RelationPicker
          label={field.name}
          targetCollectionId={field.relationTarget}
          value={raw}
          relationTitles={relationTitles}
          token={token}
          onChange={(next) => save(next)}
        />
      );

    default:
      return (
        <TextCell
          id={cellInputId}
          name={cellInputName}
          initial={typeof raw === "string" ? raw : ""}
          onCommit={(v) => save(v)}
          label={field.name}
        />
      );
  }
}

function PersonCell({
  inputId,
  inputName,
  value,
  label,
  principals,
  onSave,
}: {
  inputId: string;
  inputName: string;
  value: string;
  label: string;
  principals: CollectionPrincipal[];
  onSave: (v: string) => Promise<boolean> | boolean | void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const [draft, setDraft] = useState("");

  const rawStr = value.trim();
  const matched = useMemo(() => matchPrincipal(rawStr, principals), [rawStr, principals]);
  const displayLabel = matched ? matched.displayName || matched.handle || rawStr : rawStr;
  const tone = displayLabel ? avatarTone(matched?.id ?? displayLabel, matched?.kind) : "blue";

  const close = useCallback((restoreFocus = false) => {
    setAnchor(null);
    if (restoreFocus) btnRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!anchor) return;
    const onDown = (e: MouseEvent) => {
      if (popRef.current?.contains(e.target as Node)) return;
      if (btnRef.current?.contains(e.target as Node)) return;
      close(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close(true);
      }
    };
    const onScrollOrResize = () => close(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [anchor, close]);

  const filtered = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!q) return principals;
    return principals.filter(
      (p) =>
        p.displayName.toLowerCase().includes(q) ||
        p.handle.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q),
    );
  }, [principals, draft]);

  const trimmedDraft = draft.trim();
  const exactPrincipal = useMemo(
    () =>
      trimmedDraft
        ? principals.find(
            (p) =>
              p.displayName.toLowerCase() === trimmedDraft.toLowerCase() ||
              p.handle.toLowerCase() === trimmedDraft.toLowerCase(),
          )
        : undefined,
    [principals, trimmedDraft],
  );

  function pick(nextValue: string) {
    close(true);
    if (nextValue === value) return;
    void onSave(nextValue);
  }

  const popWidth = 240;
  const popHeight = 260;
  const left = anchor ? Math.max(8, Math.min(anchor.left, window.innerWidth - popWidth - 8)) : 0;
  const top = anchor
    ? window.innerHeight - anchor.bottom - 8 >= popHeight
      ? anchor.bottom + 4
      : Math.max(8, anchor.top - popHeight - 4)
    : 0;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={styles.personTrigger}
        aria-label={displayLabel ? `${label}：${displayLabel}` : `${label}：空`}
        aria-haspopup="listbox"
        aria-expanded={Boolean(anchor)}
        data-cell={label}
        onClick={() => {
          if (anchor) {
            close(false);
          } else {
            setDraft("");
            setAnchor(btnRef.current?.getBoundingClientRect() ?? null);
          }
        }}
      >
        {displayLabel ? (
          <span className={styles.personChip} data-testid="person-chip">
            <span className={styles.personAvatar} data-tone={tone} aria-hidden="true">
              {personInitial(displayLabel)}
            </span>
            <span className={styles.personName}>{displayLabel}</span>
          </span>
        ) : null}
      </button>

      {anchor &&
        createPortal(
          <div
            ref={popRef}
            className={styles.personPopover}
            style={{ left, top }}
            role="dialog"
            aria-label={`选择${label}`}
            data-testid="person-picker-popover"
          >
            <div className={styles.personSearchWrap}>
              <input
                id={inputId}
                name={inputName}
                type="text"
                className={styles.personSearchInput}
                autoFocus
                value={draft}
                placeholder="搜索成员或输入姓名…"
                aria-label={`搜索或输入${label}`}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (exactPrincipal) {
                      pick(exactPrincipal.displayName || exactPrincipal.handle);
                    } else if (trimmedDraft) {
                      pick(trimmedDraft);
                    } else if (filtered.length === 1) {
                      const only = filtered[0]!;
                      pick(only.displayName || only.handle);
                    }
                  }
                }}
              />
            </div>

            <div className={styles.personList} role="listbox" aria-label="成员列表">
              {filtered.map((p) => {
                const name = p.displayName || p.handle;
                const active = matched?.id === p.id;
                const pTone = avatarTone(p.id, p.kind);
                return (
                  <button
                    key={p.id}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={styles.personOption}
                    data-active={active ? "true" : undefined}
                    onClick={() => pick(name)}
                  >
                    <span className={styles.personOptionMain}>
                      <span className={styles.personAvatar} data-tone={pTone} aria-hidden="true">
                        {personInitial(name)}
                      </span>
                      <span className={styles.personOptionText}>{name}</span>
                      {p.kind === "agent" && <span className={styles.personAgentTag}>Agent</span>}
                    </span>
                    {active && <span className={styles.calcCheck}>✓</span>}
                  </button>
                );
              })}

              {trimmedDraft && !exactPrincipal && (
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className={styles.personOption}
                  onClick={() => pick(trimmedDraft)}
                >
                  <span className={styles.personOptionMain}>
                    <span
                      className={styles.personAvatar}
                      data-tone={avatarTone(trimmedDraft)}
                      aria-hidden="true"
                    >
                      {personInitial(trimmedDraft)}
                    </span>
                    <span className={styles.personOptionText}>使用「{trimmedDraft}」</span>
                  </span>
                </button>
              )}

              {filtered.length === 0 && !trimmedDraft && (
                <div className={styles.personEmpty}>暂无成员，可直接输入姓名后回车</div>
              )}

              {rawStr && (
                <>
                  <div className={styles.calcDivider} />
                  <button
                    type="button"
                    className={styles.personClearBtn}
                    onClick={() => pick("")}
                  >
                    清除人员
                  </button>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function TextCell({
  id,
  name,
  initial,
  onCommit,
  type = "text",
  placeholder,
  label,
}: {
  id: string;
  name: string;
  initial: string;
  onCommit: (v: string) => boolean | void | Promise<boolean | void>;
  type?: "text" | "number" | "url";
  placeholder?: string;
  label: string;
}) {
  const [value, setValue] = useState(initial);
  const committed = useRef(initial);
  const skipCommit = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (document.activeElement === inputRef.current) return;
    setValue(initial);
    committed.current = initial;
  }, [initial]);

  async function commit() {
    if (skipCommit.current) {
      skipCommit.current = false;
      return;
    }
    if (value === committed.current) return;
    const previous = committed.current;
    committed.current = value;
    if ((await onCommit(value)) === false) {
      committed.current = previous;
      setValue(previous);
    }
  }

  return (
    <input
      id={id}
      name={name}
      ref={inputRef}
      className={styles.input}
      data-cell={label}
      type={type}
      placeholder={placeholder}
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        const input = e.target as HTMLInputElement;
        if (e.key === "Enter") {
          e.preventDefault();
          input.blur();
          focusSibling(input, e.shiftKey ? -1 : 1);
        } else if (e.key === "Escape") {
          e.preventDefault();
          setValue(committed.current);
          skipCommit.current = true;
          input.blur();
        }
      }}
      aria-label={label}
    />
  );
}

function focusSibling(from: HTMLElement, dir: 1 | -1) {
  const td = from.closest("td");
  const tr = td?.parentElement as HTMLTableRowElement | null;
  if (!td || !tr) return;
  const col = Array.prototype.indexOf.call(tr.children, td);
  const target = (dir === 1 ? tr.nextElementSibling : tr.previousElementSibling) as HTMLTableRowElement | null;
  const cell = target?.children[col];
  cell?.querySelector<HTMLElement>("input, select, button, [tabindex]")?.focus();
}

function DocPageIcon({ className }: { className?: string }) {
  return (
    <svg
      width={15}
      height={15}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}
