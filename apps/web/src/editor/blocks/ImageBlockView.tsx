import { lazy, Suspense } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";
import styles from "./ImageBlockView.module.css";

const LazyImageBlockCard = lazy(() => import("./ImageBlockCard.tsx"));

export function ImageBlockView(props: NodeViewProps) {
  return (
    <Suspense
      fallback={
        <NodeViewWrapper className={styles.wrapper} data-type="image-block" contentEditable={false}>
          <div className={styles.placeholder}>正在加载图片…</div>
        </NodeViewWrapper>
      }
    >
      <LazyImageBlockCard {...props} />
    </Suspense>
  );
}
