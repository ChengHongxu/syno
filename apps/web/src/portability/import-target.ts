interface ImportSpace {
  id: string;
  name: string;
  archivedAt?: string | null;
}

export function resolveImportSpace(spaces: readonly ImportSpace[], selectedId: string | null, activeId: string | null) {
  const activeSpaces = spaces.filter((space) => !space.archivedAt);
  return {
    spaces: activeSpaces,
    target: activeSpaces.find((space) => space.id === selectedId)
      ?? activeSpaces.find((space) => space.id === activeId)
      ?? activeSpaces[0],
  };
}
