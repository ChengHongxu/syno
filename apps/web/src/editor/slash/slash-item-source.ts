import type { SlashCommand } from "./SlashMenu.ts";
import { matchSlashCommands } from "./match-commands.ts";

type SlashItems = { query: string; loading: boolean; items: SlashCommand[] };

export function createSlashItemSource<Props extends SlashItems>(
  importCommands: () => Promise<SlashCommand[]>,
  onReady: (props: Props) => void,
) {
  let latest: Props | undefined;
  let builtIn: SlashCommand[] | undefined;
  let request: Promise<SlashCommand[]> | undefined;

  function update(props: Props): Props {
    latest = props;
    return props.loading && builtIn ? { ...props, items: matchSlashCommands(builtIn, props.query) } : props;
  }

  return {
    update,
    exit() { latest = undefined; },
    load() {
      return request ??= importCommands().then((commands) => {
        builtIn = commands;
        if (latest?.loading) onReady(update(latest));
        return commands;
      });
    },
  };
}
