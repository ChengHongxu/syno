import { DropdownMenu, MenuItem } from "@syno/ui";
import { navigate } from "../../router/router.ts";
import styles from "../Shell.module.css";
import { NestedDocIcon } from "./icons.tsx";
import type { SpaceRow } from "./types.ts";

export default function SpaceSwitcher({ spaces, selectedId, onNavigate }: {
  spaces: SpaceRow[];
  selectedId: string | null;
  onNavigate: () => void;
}) {
  return (
    <DropdownMenu trigger={<NestedDocIcon className={styles.navIcon} />} triggerProps={{
      className: styles.navItem, variant: "ghost", size: "sm", title: "切换空间", "aria-label": "切换空间",
    }}>
      {spaces.map(({ id, name }) => (
        <MenuItem key={id} active={id === selectedId} aria-current={id === selectedId || undefined} onClick={() => {
          onNavigate();
          navigate({ kind: "space", spaceId: id });
        }}>{name}</MenuItem>
      ))}
    </DropdownMenu>
  );
}
