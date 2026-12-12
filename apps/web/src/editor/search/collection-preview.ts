import { FIELD_TYPE_LABEL, formatDateValue, getPrimaryFieldId } from "../collection/optionUtils.ts";
import type { Field, RecordRow } from "../collection/RecordPeek.tsx";

interface CollectionPreviewResult {
  fields: Field[];
  rows: Array<Pick<RecordRow, "id" | "title" | "props">>;
}

export function collectionPreviewFields(fields: readonly Field[]) {
  const visible = fields.filter((field) => !field.hidden && !field.sensitive);
  return {
    tags: visible.slice(0, 6).map(({ id, name, type }) => ({
      id,
      label: `${name} · ${FIELD_TYPE_LABEL[type] ?? type}`,
    })),
    remaining: Math.max(0, visible.length - 6),
  };
}

function previewValue(field: Field, value: unknown): string {
  switch (field.type) {
    case "date":
    case "createdTime":
    case "lastEditedTime":
      return formatDateValue(value);
    case "multiSelect":
      return Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string").join("、")
        : "";
    case "checkbox":
      return value === true ? "已勾选" : "";
    case "text":
    case "status":
    case "select":
    case "number":
    case "uniqueId":
      return typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
    default:
      return "";
  }
}

export function buildCollectionPreview({ fields, rows }: CollectionPreviewResult) {
  const primaryId = getPrimaryFieldId(fields);
  const primary = fields.find((field) => field.id === primaryId);
  const summaryFields = fields.filter(
    (field) => field.id !== primaryId && !field.hidden && !field.sensitive,
  );

  return {
    fields: collectionPreviewFields(fields),
    records: rows.slice(0, 5).map((row) => {
      const primaryValue = primary && !primary.hidden && !primary.sensitive
        ? row.props[primary.id]
        : null;
      const summary: string[] = [];
      for (const field of summaryFields) {
        const value = previewValue(field, row.props[field.id]);
        if (value) summary.push(`${field.name} ${value}`);
        if (summary.length === 2) break;
      }
      return {
        id: row.id,
        title: (typeof primaryValue === "string" && primaryValue.trim()) || row.title || "无标题",
        summary: summary.join(" · "),
      };
    }),
  };
}
