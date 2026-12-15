import { useSyncExternalStore } from "react";
import { COMMAND_DEFINITIONS, readKeybindingOverrides, subscribeKeybindings, type CommandId } from "../lib/commands.ts";
import { formatShortcut } from "../lib/shortcuts.ts";

export function getCommandShortcutText(
  commandId: string,
  overrides: Readonly<Partial<Record<CommandId, string>>> = readKeybindingOverrides(),
  mac?: boolean,
): string | null {
  const command = COMMAND_DEFINITIONS.find(({ id }) => id === commandId);
  return command ? formatShortcut(overrides[command.id] ?? command.defaultShortcut, mac) : null;
}

export interface ShortcutHintProps {
  commandId: string;
}

export function ShortcutHint({ commandId }: ShortcutHintProps) {
  const text = useSyncExternalStore(
    subscribeKeybindings,
    () => getCommandShortcutText(commandId),
    () => getCommandShortcutText(commandId, {}, false),
  );
  return text && <kbd className="ui-shortcut-hint">{text}</kbd>;
}
