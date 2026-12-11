import type { SlashCommand } from "./SlashMenu.ts";

export function matchSlashCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const search = query.trim().toLowerCase();
  if (!search) return commands;
  return commands.filter(({ title, description, keywords }) =>
    title.toLowerCase().includes(search) || description.toLowerCase().includes(search) ||
    keywords?.some((keyword) => keyword.toLowerCase().includes(search)),
  );
}
