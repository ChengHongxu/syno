import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { dismissOverlayOnEscape, registerOverlay } from "@syno/ui";
import { MAX_TAGS, TAG_COLOR_OPTIONS, appendTagValues, normalizeTag, resolveTagColor, tagColorStyle, type TagColor } from "../lib/tags.ts";
import { setTagColor, useWorkspaceTags } from "../lib/useWorkspaceTags.ts";
import styles from "./TagInput.module.css";

interface Props {
  token?: string;
  value: readonly string[];
  onChange: (tags: string[]) => void;
  inheritedTags?: readonly string[];
  placeholder?: string;
  label?: string;
  readOnly?: boolean;
  disabled?: boolean;
  busy?: boolean;
}

export function TagInput({ token, value, onChange, inheritedTags = [], placeholder = "添加标签，回车确认…",
  label = "标签", readOnly = false, disabled = false, busy = false }: Props) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [error, setError] = useState("");
  const workspaceTags = token !== undefined;
  const ownTags = workspaceTags ? value : [...new Set(value)];
  const { tags, colors } = useWorkspaceTags(open || value.length || inheritedTags.length ? token ?? null : null,
    100, 0, open && !readOnly && !disabled ? draft : "");
  const suggestions = tags.map(({ tag }) => tag).filter((tag) =>
    !value.includes(tag) && !inheritedTags.includes(tag),
  ).slice(0, 7);
  const expanded = open && workspaceTags && !disabled && suggestions.length > 0;

  function commit(raw: string) {
    const tag = normalizeTag(raw);
    if (!tag || (value.length >= MAX_TAGS && !value.includes(tag))) {
      setError(!tag ? "标签须包含 1–64 个字符" : "最多添加 50 个标签");
      return;
    }
    if (!value.includes(tag)) onChange([...value, tag]);
    setDraft("");
    setError("");
    setActive(-1);
    setOpen(false);
  }

  function commitLocal() {
    const next = appendTagValues(value, draft);
    if (next) onChange(next);
    setDraft("");
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (!workspaceTags) {
      if (event.key === "Enter" || event.key === "," || event.key === "，") {
        event.preventDefault();
        commitLocal();
      }
      return;
    }
    if (busy && (["Enter", ",", "，"].includes(event.key) || (event.key === "Backspace" && !draft))) {
      event.preventDefault();
      return;
    }
    if (event.key === "Escape" && open) {
      event.stopPropagation();
      event.preventDefault();
      setOpen(false);
      setActive(-1);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      setOpen(true);
      const step = event.key === "ArrowDown" ? 1 : -1;
      if (suggestions.length) setActive(active < 0 ? (step > 0 ? 0 : suggestions.length - 1)
        : (active + step + suggestions.length) % suggestions.length);
      return;
    }
    if (event.key === "Enter" || event.key === "," || event.key === "，") {
      event.preventDefault();
      const suggested = event.key === "Enter" && expanded ? suggestions[active] : undefined;
      if (suggested || draft.trim()) commit(suggested ?? draft);
      return;
    }
    if (event.key === "Backspace" && !draft && value.length) {
      event.preventDefault();
      onChange(value.slice(0, -1));
    }
  }

  return (
    <div className={styles.tags} role="group" aria-label={label} aria-busy={busy || undefined}>
      {[...ownTags, ...inheritedTags.filter((tag) => !ownTags.includes(tag))].map((tag, index) => {
        const inherited = index >= ownTags.length;
        const color = resolveTagColor(tag, colors);
        const text = workspaceTags ? `#${tag}` : tag;
        return (
          <span key={tag} className={styles.chip} data-inherited={inherited || undefined} data-color={color}
            style={tagColorStyle(color)} title={inherited ? "继承自所属空间" : undefined}>
            {token && !readOnly ? (
              <TagColorPicker token={token} tag={tag} selected={Object.hasOwn(colors, tag) ? color : null}
                disabled={disabled} onError={setError} />
            ) : <span>{text}</span>}
            {!inherited && !readOnly && (
              <button type="button" className={styles.remove} disabled={disabled || busy} aria-label={"移除标签 " + tag}
                onClick={() => { input.current?.focus(); onChange(value.filter((item) => item !== tag)); }}>×</button>
            )}
          </span>
        );
      })}
      {!readOnly && (
        <div className={styles.entry}>
          <input ref={input} className={styles.input} value={draft} placeholder={placeholder} disabled={disabled}
            aria-label={label} role={workspaceTags ? "combobox" : undefined} aria-autocomplete={workspaceTags ? "list" : undefined}
            aria-expanded={workspaceTags ? expanded : undefined} autoComplete="off"
            aria-controls={expanded ? id : undefined} aria-invalid={Boolean(error)}
            aria-describedby={error ? id + "-error" : undefined}
            aria-activedescendant={expanded && suggestions[active] ? id + "-" + active : undefined}
            onFocus={() => setOpen(workspaceTags)} onBlur={() => {
              setOpen(false); setActive(-1);
              if (!workspaceTags) commitLocal();
            }}
            onChange={(event) => { setDraft(event.target.value); setOpen(workspaceTags); setActive(-1); setError(""); }}
            onKeyDown={onKeyDown} />
          {expanded && (
            <ul id={id} className={styles.suggestions} role="listbox" aria-label="标签建议">
              {suggestions.map((tag, index) => (
                <li key={tag} id={id + "-" + index} role="option" aria-selected={active === index}
                  onPointerDown={(event) => event.preventDefault()} onClick={() => { if (!busy) commit(tag); }}>#{tag}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      {error && <span id={id + "-error"} className={styles.error} role="alert">{error}</span>}
    </div>
  );
}

export function TagColorPicker({ token, tag, selected, disabled, onError }: {
  token: string;
  tag: string;
  selected: TagColor | null;
  disabled?: boolean;
  onError: (message: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const palette = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const content = palette.current;
    if (!open || !content) return;
    const unregister = registerOverlay({ id, content, opener: trigger.current });
    const onKeyDown = (event: KeyboardEvent) => dismissOverlayOnEscape(id, event, () => content.hidePopover());
    document.addEventListener("keydown", onKeyDown);
    content.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      unregister();
    };
  }, [id, open]);

  function pick(color: TagColor | null) {
    palette.current?.hidePopover();
    onError("");
    void setTagColor(token, tag, color).catch(() => onError("无法保存标签颜色，请重试。"));
  }

  return (
    <>
      <button ref={trigger} type="button" className={styles.colorTrigger} popoverTarget={id}
        aria-label={`设置 #${tag} 的颜色`} disabled={disabled}>#{tag}</button>
      <div ref={palette} id={id} className={styles.palette} popover="auto" role="group"
        aria-label={`#${tag} 的颜色`} onToggle={(event) => setOpen(event.newState === "open")}>
        {open && <>
          <button type="button" className={styles.autoColor} aria-pressed={selected === null} onClick={() => pick(null)}>
            自动配色{selected === null && <span aria-hidden> ✓</span>}
          </button>
          <div className={styles.swatches}>
            {TAG_COLOR_OPTIONS.map(({ color, label }) => (
              <button key={color} type="button" className={styles.swatch} style={tagColorStyle(color)} data-color={color}
                aria-label={label} aria-pressed={color === selected} title={label} onClick={() => pick(color)}>
                {color === selected && <span aria-hidden>✓</span>}
              </button>
            ))}
          </div>
        </>}
      </div>
    </>
  );
}
