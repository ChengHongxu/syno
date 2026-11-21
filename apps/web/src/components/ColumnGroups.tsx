import { useLayoutEffect, useState } from 'react';
import { Button } from '@syno/ui';

export function useContainerWidth() {
  const [element, ref] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return { ref, width };
}

export function groupColumns<T>(columns: T[], available: number, widthOf: (column: T) => number) {
  const groups: T[][] = [[]];
  let used = 0;
  for (const column of columns) {
    const width = widthOf(column);
    if (used && used + width > available) {
      groups.push([]);
      used = 0;
    }
    groups[groups.length - 1]!.push(column);
    used += width;
  }
  return groups;
}

export function ColumnGroups({ index, count, onChange }: {index: number; count: number; onChange: (index: number) => void}) {
  if (count <= 1) return null;
  return <nav aria-label="列分组" style={{display: 'flex', alignItems: 'center', gap: 'var(--space-sm)'}}>
    <Button size="sm" disabled={!index} onClick={() => onChange(index - 1)}>上一组列</Button>
    <span aria-live="polite">{index + 1} / {count}</span>
    <Button size="sm" disabled={index + 1 === count} onClick={() => onChange(index + 1)}>下一组列</Button>
  </nav>;
}
