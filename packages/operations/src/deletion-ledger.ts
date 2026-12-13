import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { onTransactionCommit, type Classification, type Scope } from "@syno/db";
import { ulid } from "@syno/shared";
import type { PoolClient } from "pg";
import { scrubDeletedResourceArtifacts } from "./audit.js";
import { emitDomainEvent, type ResourceKind } from "./domain-events.js";
import { effectiveNodeTagsSql } from "./policy.js";
import type { OpContext } from "./types.js";

export type DeletionRecord = {
  workspaceId: string;
  resourceRef: string;
  resourceKind: ResourceKind;
  resourceId: string;
  deletionRef: string;
  revision: string;
  scope: Scope;
  classification: Classification;
  spaceId?: string | null;
  deletedBy: string;
  reason: string | null;
  deletedAt: Date | string;
};

export const DELETION_RECORD_COLUMNS = `workspace_id as "workspaceId", resource_ref as "resourceRef",
  resource_kind as "resourceKind", resource_id as "resourceId", deletion_ref as "deletionRef", deleted_revision as revision,
  scope, classification, space_id as "spaceId", deleted_by as "deletedBy", reason, deleted_at as "deletedAt"`;

export function deletionLedgerPath(explicit?: string, backupsDir = process.env.SYNO_BACKUPS_DIR || ".data/backups") {
  return resolve(explicit || process.env.SYNO_DELETION_LEDGER_PATH || join(backupsDir, "deletion-ledger.ndjson"));
}

const deletionKey = (row: DeletionRecord) => JSON.stringify([row.workspaceId, row.resourceRef]);

export async function readDeletionLedger(path: string): Promise<DeletionRecord[]> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return contents.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as DeletionRecord);
}

export function deduplicateDeletions(records: DeletionRecord[]) {
  const entries = new Map<string, DeletionRecord>();
  for (const record of records) {
    const key = deletionKey(record);
    const previous = entries.get(key);
    if (!previous || BigInt(record.revision) > BigInt(previous.revision)) entries.set(key, record);
  }
  return [...entries.values()];
}

export async function appendDeletionLedger(path: string, records: DeletionRecord[]) {
  if (!records.length) return;
  await mkdir(dirname(path), { recursive: true });
  for (const record of records) {
    await appendFile(path, JSON.stringify(record) + "\n", { mode: 0o600, flush: true });
  }
}

export async function exportDeletionLedger(path: string, records: DeletionRecord[]) {
  const existing = new Map(deduplicateDeletions(await readDeletionLedger(path)).map((record) => [deletionKey(record), record]));
  await appendDeletionLedger(path, records.filter((record) => {
    const previous = existing.get(deletionKey(record));
    return !previous || BigInt(record.revision) > BigInt(previous.revision);
  }));
}

export async function upsertDeletedResource(c: PoolClient, record: DeletionRecord) {
  const row = await c.query<DeletionRecord>(`insert into deleted_resources (workspace_id, resource_ref, resource_kind,
      resource_id, deletion_ref, deleted_revision, scope, classification, deleted_by, reason, deleted_at, space_id)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    on conflict (workspace_id, resource_ref) do update set
      deletion_ref = excluded.deletion_ref, deleted_revision = excluded.deleted_revision,
      scope = excluded.scope, classification = excluded.classification, deleted_by = excluded.deleted_by,
      reason = excluded.reason, deleted_at = excluded.deleted_at, space_id = excluded.space_id, consumer_acks = '{}'::jsonb
    where excluded.deleted_revision > deleted_resources.deleted_revision
    returning ${DELETION_RECORD_COLUMNS}`,
  [record.workspaceId, record.resourceRef, record.resourceKind, record.resourceId, record.deletionRef,
    record.revision, record.scope, record.classification, record.deletedBy, record.reason, record.deletedAt, record.spaceId ?? null]);
  return row.rows[0];
}

export async function recordPermanentDeletion(c: PoolClient, ctx: OpContext, input: {
  id: string; kind: ResourceKind; revision: string; scope: Scope; classification: Classification;
  spaceId?: string | null; reason?: string; emit?: boolean;
}) {
  const workspaceId = ctx.principal.workspace_id;
  const record = await upsertDeletedResource(c, {
    workspaceId, resourceRef: `syno:${input.kind}:${input.id}`, resourceKind: input.kind, resourceId: input.id,
    deletionRef: "syno:deletion:" + ulid(), revision: input.revision, scope: input.scope, classification: input.classification,
    deletedBy: ctx.principal.id, reason: input.reason ?? null, deletedAt: new Date(), spaceId: input.spaceId,
  });
  await scrubDeletedResourceArtifacts(c, workspaceId, input.kind, input.id);
  if (!record) return;
  if (input.emit !== false) {
    await emitDomainEvent(c, { workspaceId, type: "syno.resource.deleted", subjectRef: record.resourceRef,
      resourceKind: input.kind, resourceId: input.id, revision: input.revision, scope: input.scope,
      classification: input.classification, spaceId: input.spaceId, correlationId: ctx.correlationId,
      requestId: ctx.requestId, data: { deletion_ref: record.deletionRef } });
  }
  const path = deletionLedgerPath();
  onTransactionCommit(c, async () => {
    try {
      await appendDeletionLedger(path, [record]);
    } catch (error) {
      console.error("[deletion ledger] append failed", (error as NodeJS.ErrnoException).code ?? "unknown");
    }
  });
  return record;
}

export async function projectDocumentDeletions(c: PoolClient, ctx: OpContext, ids: string[], permanent: boolean) {
  const workspaceId = ctx.principal.workspace_id;
  const tags = effectiveNodeTagsSql("n");
  const rows = await c.query<{ id: string; type: string; space_id: string; revision: string; scope: Scope; classification: Classification }>(
    `select n.id, n.type, n.space_id, n.revision, ${tags.scope} as scope, ${tags.classification} as classification
      from nodes n where n.workspace_id = $1 and n.id = any($2::text[]) order by n.id for update of n`, [workspaceId, ids]);
  // Cascading grant deletions bump the workspace epoch. Lock in the same order as a soft delete.
  if (permanent) await c.query("select id from workspaces where id = $1 for no key update", [workspaceId]);
  let rootDeletionRef: string | undefined;
  for (const row of rows.rows) {
    if (permanent) {
      const record = await recordPermanentDeletion(c, ctx, { id: row.id, kind: "document", revision: String(BigInt(row.revision) + 1n),
        scope: row.scope, classification: row.classification, spaceId: row.space_id, emit: row.type === "doc" });
      if (row.id === ids[0]) rootDeletionRef = record?.deletionRef;
    } else if (row.type === "doc") {
      const deletionRef = "syno:deletion:" + ulid();
      await emitDomainEvent(c, { workspaceId, type: "syno.resource.deleted", subjectRef: "syno:document:" + row.id,
        resourceKind: "document", resourceId: row.id, revision: row.revision, scope: row.scope, classification: row.classification,
        spaceId: row.space_id, correlationId: ctx.correlationId, requestId: ctx.requestId, data: { deletion_ref: deletionRef } });
    }
  }
  return rootDeletionRef;
}
