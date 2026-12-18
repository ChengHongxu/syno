import type { PoolClient } from "pg";
import type { NodeRow } from "@syno/db";
import { AppError } from "@syno/shared";
import type { CollectionField } from "./ops/collections.js";
import { lockNodesAndAncestors } from "./node-ancestry.js";

export const journalPageProps = ["icon", "cover", "coverPos", "pageStyle", "favorite", "tags"];

export function resolveRecordPrimaryTextField(fields: CollectionField[]) {
  const text = fields.filter(({ id, type }) => type === "text" && !journalPageProps.includes(id));
  return text.find(({ primary }) => primary === true) ?? text.find(({ id }) => id === "title") ?? text[0];
}

// Both collection and journal operations interpret a date range by its start day.
export function journalRecordDateSql(field: string, alias = "n") {
  return `left(coalesce(${alias}.props->${field}->>'start', ${alias}.props->>${field}), 10)`;
}

export async function lockJournalCollections(c: PoolClient, workspaceId: string, ids: string[]) {
  for (const id of [...new Set(ids)].sort()) {
    await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`journal:${workspaceId}:${id}`]);
  }
}

export async function lockRecordAndCollection(c: PoolClient, workspaceId: string, recordId: string) {
  const { rows: [initial] } = await c.query<Pick<NodeRow, "parent_id" | "space_id">>(
    "select parent_id, space_id from nodes where id = $1 and deleted_at is null", [recordId],
  );
  const parentId = initial?.parent_id ?? null;
  const locked = await lockNodesAndAncestors(c, workspaceId, [], parentId ? [recordId, parentId] : [recordId], "update");
  const record = locked.find(({ id }) => id === recordId);
  if (record && !record.deleted_at && (record.parent_id !== parentId || record.space_id !== initial?.space_id)) {
    throw new AppError("conflict", "记录所属集合已变更，请重试");
  }
}

export function journalRecordDay(value: unknown) {
  const start = value && typeof value === "object" && "start" in value ? value.start : value;
  return typeof start === "string" ? start.slice(0, 10) : null;
}

export async function assertUniqueJournalDate(c: PoolClient, collection: Pick<NodeRow, "id" | "workspace_id">,
  fieldId: string, value: unknown, recordId: string | null = null) {
  const day = journalRecordDay(value);
  if (day === null) return;
  const isDefault = fieldId === "journal_date";
  const field = isDefault ? "'journal_date'" : "$5::text";
  const { rowCount } = await c.query(
    `select 1 from nodes n where n.workspace_id = $1 and n.parent_id = $2 and n.type = 'record'
      and n.deleted_at is null and n.props ? ${field} and ${journalRecordDateSql(field)} = $3
      and n.id is distinct from $4 limit 1`,
    [collection.workspace_id, collection.id, day, recordId, ...(isDefault ? [] : [fieldId])],
  );
  if (rowCount) throw new AppError("conflict", "日记数据库中已存在该日期的记录");
}

export function journalDateFieldIds(collection: Pick<NodeRow, "props">, fields: CollectionField[], selectedId?: string) {
  const ids = new Set<string>();
  if (selectedId) ids.add(selectedId);
  if (collection.props.synoJournalDb === true) {
    const field = fields.find(({ type, id }) => type === "date" && !journalPageProps.includes(id));
    if (field) ids.add(field.id);
  }
  return ids;
}
