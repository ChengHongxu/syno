export interface ManagedSpace {
  id: string;
  name: string;
  icon: string | null;
  archivedAt: string | null;
  defaultTags: string[];
  defaultSensitivity: "public" | "normal" | "confidential" | "restricted";
}

export interface SpaceList {
  spaces: ManagedSpace[];
}

export const ALL_SPACES = { includeArchived: true };

export function groupSpaces(spaces: readonly ManagedSpace[]) {
  return {
    active: spaces.filter((space) => !space.archivedAt),
    archived: spaces.filter((space) => Boolean(space.archivedAt)),
  };
}

export function isLastActiveSpace(space: ManagedSpace, spaces: readonly ManagedSpace[]) {
  return !space.archivedAt && !spaces.some((other) => other.id !== space.id && !other.archivedAt);
}

export function spaceIdentityFields(name: string, icon: string | null) {
  return { name: name.trim(), icon: icon?.trim() || null };
}
