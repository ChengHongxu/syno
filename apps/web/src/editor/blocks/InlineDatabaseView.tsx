import { lazy, Suspense } from "react";
import { NodeViewWrapper, type NodeViewProps } from "@tiptap/react";

const LazyInlineDatabaseCard = lazy(() => import("./InlineDatabaseCard.tsx"));

export function InlineDatabaseView({
  node,
  updateAttributes,
  deleteNode,
  selected,
  editor,
}: NodeViewProps) {
  const collectionId = typeof node.attrs["collectionId"] === "string" ? node.attrs["collectionId"] : "";
  const rawViewType = node.attrs["viewType"];
  const viewType =
    rawViewType === "kanban" || rawViewType === "calendar" || rawViewType === "list"
      ? rawViewType
      : "table";
  const linked = node.attrs["linked"] === true;
  const rawViewConfig = node.attrs["viewConfig"];

  return (
    <NodeViewWrapper
      as="div"
      style={{ margin: "12px 0", width: "100%", minWidth: 0, userSelect: "none" }}
      data-type="inline-database"
      data-testid="inline-database-block"
      data-collection-id={collectionId}
      data-view-type={viewType}
      data-linked={linked ? "true" : "false"}
      data-selected={selected ? "true" : undefined}
      contentEditable={false}
    >
      <Suspense fallback={<div style={{ height: 96 }} aria-busy="true" />}>
        <LazyInlineDatabaseCard
          collectionId={collectionId}
          rawViewType={rawViewType}
          rawViewConfig={rawViewConfig}
          linked={linked}
          editable={editor.isEditable}
          editor={editor}
          updateAttributes={updateAttributes}
          deleteNode={deleteNode}
        />
      </Suspense>
    </NodeViewWrapper>
  );
}
