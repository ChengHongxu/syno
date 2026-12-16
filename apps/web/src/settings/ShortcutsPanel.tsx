import { Button } from "@syno/ui";
import { useEffect, useState } from "react";
import { COMMAND_DEFINITIONS, eventToKeybinding, resolveEffectiveKeybindings, type CommandId } from "../lib/commands.ts";
import { formatShortcut } from "../lib/shortcuts.ts";
import type { AppearancePanelProps } from "./PreferencesPanel.tsx";
import styles from "./PreferencesPanel.module.css";

const EDITOR_SHORTCUTS = [
  { label: "打开块插入菜单", keys: "/" },
  { label: "插入页面双向链接", keys: "[[" },
  { label: "关闭弹层或抽屉", keys: "Esc" },
];

export default function ShortcutsPanel({ appearance, updateAppearance, feedback }: AppearancePanelProps) {
  const { customKeybindings } = appearance;
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [conflict, setConflict] = useState<string>();
  const bindings = resolveEffectiveKeybindings(customKeybindings);

  useEffect(() => {
    if (!recording) return;
    const command = COMMAND_DEFINITIONS.find(({ id }) => id === recording)!;
    function record(event: KeyboardEvent) {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(null);
        setConflict(undefined);
        return;
      }
      const shortcut = eventToKeybinding(event);
      if (!shortcut) return;
      const effective = resolveEffectiveKeybindings(customKeybindings);
      const other = COMMAND_DEFINITIONS.find(({ id }) => id !== command.id && effective[id] === shortcut);
      if (other) {
        setConflict(`${formatShortcut(shortcut)} 已用于「${other.label}」，请选择其他组合键。`);
        return;
      }
      const next = { ...customKeybindings };
      if (shortcut === command.defaultShortcut) delete next[command.id];
      else next[command.id] = shortcut;
      setRecording(null);
      setConflict(undefined);
      updateAppearance({ customKeybindings: next }, `已更新「${command.label}」快捷键为 ${formatShortcut(shortcut)}`);
    }
    window.addEventListener("keydown", record, true);
    return () => window.removeEventListener("keydown", record, true);
  }, [recording, customKeybindings, updateAppearance]);

  function resetShortcut(id: CommandId) {
    const next = { ...customKeybindings };
    delete next[id];
    setRecording(null);
    setConflict(undefined);
    updateAppearance({ customKeybindings: next }, "已恢复默认快捷键");
  }

  return (
    <section className={styles.panel} aria-label="快捷键">
      <header className={styles.header}>
        <div className={styles.rowInfo}>
          <h2 className={styles.title}>快捷键</h2>
          <p className={styles.rowHint}>点击快捷键后按下新组合键，按 Esc 取消录制。</p>
        </div>
        <Button type="button" variant="ghost" size="sm" disabled={!Object.keys(customKeybindings).length} onClick={() => {
          setRecording(null);
          setConflict(undefined);
          updateAppearance({ customKeybindings: {} }, "已恢复全部默认快捷键");
        }}>恢复全部默认快捷键</Button>
      </header>
      {conflict ? <p className={styles.errorMsg} role="alert">{conflict}</p> : feedback}
      <div>
        {COMMAND_DEFINITIONS.map((command) => {
          const isRecording = recording === command.id;
          return (
            <div className={styles.shortcutRow} key={command.id}>
              <div className={styles.rowInfo}>
                <span className={styles.rowLabel}>{command.label}</span>
                <span className={styles.rowHint}>{command.description}</span>
              </div>
              <div className={styles.shortcutControls}>
                {customKeybindings[command.id] && !isRecording && (
                  <Button type="button" variant="ghost" size="sm" aria-label={`重置「${command.label}」快捷键`}
                    onClick={() => resetShortcut(command.id)}>重置</Button>
                )}
                <Button type="button" size="sm" variant="default" className={styles.kbdBtn}
                  aria-label={`${command.label}，${isRecording ? "录制中" : formatShortcut(bindings[command.id])}`}
                  data-recording={isRecording || undefined} data-testid={`shortcut-btn-${command.id}`} onClick={() => {
                    setConflict(undefined);
                    setRecording(isRecording ? null : command.id);
                  }}>
                  {isRecording ? "按下新组合键…" : formatShortcut(bindings[command.id])}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
      <section aria-labelledby="editor-shortcuts-heading">
        <h3 id="editor-shortcuts-heading" className={styles.sectionTitle}>编辑器快捷键</h3>
        {EDITOR_SHORTCUTS.map(({ label, keys }) => (
          <div className={styles.shortcutRow} key={label}>
            <span className={styles.rowLabel}>{label}</span>
            <kbd className={styles.kbd}>{keys}</kbd>
          </div>
        ))}
      </section>
    </section>
  );
}
