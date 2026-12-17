export function appendUniqueRows<T extends { id: string }>(previous: readonly T[], incoming: readonly T[]): T[] {
  const seen = new Set(previous.map((row) => row.id));
  return [...previous, ...incoming.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  })];
}
