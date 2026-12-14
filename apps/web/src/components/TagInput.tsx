import { useId, useRef, useState, type KeyboardEvent } from "react";
import { MAX_TAGS, normalizeTag } from "../lib/tags.ts";
import { useWorkspaceTags } from "../lib/useWorkspaceTags.ts";
import styles from "./TagInput.module.css";

interface Props {
  token: string;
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
  const needle = normalizeTag(draft);
  const { tags } = useWorkspaceTags(open && !readOnly && !disabled ? token : null, 100, 0, needle);
  const suggestions = tags.map(({ tag }) => tag).filter((tag) =>
    !value.includes(tag) && !inheritedTags.includes(tag) && tag.toLocaleLowerCase().includes(needle.toLocaleLowerCase()),
  ).slice(0, 7);
  const expanded = open && !disabled && suggestions.length > 0;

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

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
      {inheritedTags.filter((tag) => !value.includes(tag)).map((tag) => (
        <span key={tag} className={styles.inherited} title="继承自所属空间">#{tag}</span>
      ))}
      {value.map((tag) => (
        <span key={tag} className={styles.chip}>
          <span>#{tag}</span>
          {!readOnly && (
            <button type="button" className={styles.remove} disabled={disabled || busy} aria-label={"移除标签 " + tag}
              onClick={() => { input.current?.focus(); onChange(value.filter((item) => item !== tag)); }}>×</button>
          )}
        </span>
      ))}
      {!readOnly && (
        <div className={styles.entry}>
          <input ref={input} className={styles.input} value={draft} placeholder={placeholder} disabled={disabled}
            aria-label={label} role="combobox" aria-autocomplete="list" aria-expanded={expanded} autoComplete="off"
            aria-controls={expanded ? id : undefined} aria-invalid={Boolean(error)}
            aria-describedby={error ? id + "-error" : undefined}
            aria-activedescendant={expanded && suggestions[active] ? id + "-" + active : undefined}
            onFocus={() => setOpen(true)} onBlur={() => { setOpen(false); setActive(-1); }}
            onChange={(event) => { setDraft(event.target.value); setOpen(true); setActive(-1); setError(""); }}
            onKeyDown={onKeyDown} />
          {expanded && (
            <ul id={id} className={styles.suggestions} role="listbox" aria-label="标签建议">
              {suggestions.map((tag, index) => (
                <li key={tag} id={id + "-" + index} role="option" aria-selected={active === index}
                  onPointerDown={(event) => event.preventDefault()} onClick={() => { if (!busy) commit(tag); }}>#{tag}</li>
              ))}
            </ul>
          )}
          {error && <span id={id + "-error"} className={styles.error} role="alert">{error}</span>}
        </div>
      )}
    </div>
  );
}
