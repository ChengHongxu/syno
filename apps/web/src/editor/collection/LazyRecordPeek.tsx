import { Suspense, lazy, type ComponentProps } from "react";
import type { RecordPeek } from "./RecordPeek.tsx";

const Peek = lazy(async () => ({ default: (await import("./RecordPeek.tsx")).RecordPeek }));

export function LazyRecordPeek(props: ComponentProps<typeof RecordPeek>) {
  if (!props.record) return null;
  return <Suspense fallback={null}><Peek {...props} /></Suspense>;
}
