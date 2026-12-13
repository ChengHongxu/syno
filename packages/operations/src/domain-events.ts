import type { Classification, Scope } from "@syno/db";
import { ulid } from "@syno/shared";
import type { PoolClient } from "pg";
import { effectiveNodeTagsSql } from "./policy.js";
import type { OpContext } from "./types.js";

export const DOMAIN_EVENT_TYPES = ["syno.document.updated", "syno.memory.updated", "syno.resource.deleted"] as const;
export type DomainEventType = (typeof DOMAIN_EVENT_TYPES)[number];
export type ResourceKind = "document" | "memory";
export const resourceRef = (kind: ResourceKind, id: string) => `syno:${kind}:${id}`;
export type DomainEventRow = {
  seq: string;
  event_id: string;
  type: DomainEventType;
  subject_ref: string;
  resource_kind: ResourceKind;
  resource_id: string;
  revision: string;
  correlation_id: string | null;
  scope: Scope;
  classification: Classification;
  space_id: string | null;
  source_refs: string[];
  data: { status?: string; deletion_ref?: string; request_id?: string };
  occurred_at: Date;
  recorded_at: Date;
};

export async function emitDomainEvent(c: PoolClient, input: {
  workspaceId: string;
  type: DomainEventType;
  resourceKind: ResourceKind;
  resourceId: string;
  eventId?: string;
  occurredAt?: Date | string;
  revision: string | number;
  correlationId?: string;
  requestId?: string;
  scope: Scope;
  classification: Classification;
  spaceId?: string | null;
  sourceRefs?: string[];
  data?: { status?: string; deletion_ref?: string };
}): Promise<string> {
  // Serialize event sequence allocation through commit within each workspace.
  await c.query("select pg_advisory_xact_lock(hashtext($1))", [`changes:${input.workspaceId}`]);
  const id = input.eventId ?? ulid();
  const data = input.type === "syno.resource.deleted"
    ? { deletion_ref: input.data?.deletion_ref }
    : { status: input.data?.status };
  await c.query(`insert into domain_events (event_id, workspace_id, type, subject_ref, resource_kind, resource_id,
      revision, correlation_id, request_id, scope, classification, space_id, source_refs, data, occurred_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,coalesce($15,clock_timestamp()))`,
  [id, input.workspaceId, input.type, resourceRef(input.resourceKind, input.resourceId), input.resourceKind, input.resourceId, input.revision,
    input.correlationId ?? null, input.requestId ?? null, input.scope, input.classification, input.spaceId ?? null,
    JSON.stringify(input.type === "syno.resource.deleted" ? [] : input.sourceRefs ?? []),
    JSON.stringify({ ...data, request_id: input.requestId }), input.occurredAt ?? null]);
  return id;
}

export const DOCUMENT_UPDATE_OPS = new Set([
  "node.create", "node.setBlocks", "node.patchBlocks", "node.updateTitle", "node.updateProps", "node.updateDocument",
  "node.move", "node.restore", "node.setReviewState", "node.restoreRevision",
]);

export async function loadDocumentEventTags(c: PoolClient, workspaceId: string, ids: string[], forDeletion = false) {
  if (!ids.length) return [];
  const tags = effectiveNodeTagsSql("n");
  const result = await c.query<{ id: string; type: string; space_id: string; revision: string; scope: Scope;
    classification: Classification; review_state: string }>(
    `select n.id, n.type, n.space_id, n.revision, n.review_state, ${tags.scope} as scope, ${tags.classification} as classification
      from nodes n where n.workspace_id = $1 and n.id = any($2::text[])
        ${forDeletion ? "" : "and n.type = 'doc' and n.deleted_at is null"}
      order by n.id ${forDeletion ? "for update of n" : ""}`,
    [workspaceId, ids]);
  return result.rows;
}

export async function projectDocumentUpdates(c: PoolClient, ctx: OpContext, ids: string[]) {
  const workspaceId = ctx.principal.workspace_id;
  for (const row of await loadDocumentEventTags(c, workspaceId, ids)) {
    await emitDomainEvent(c, { workspaceId, type: "syno.document.updated",
      resourceKind: "document", resourceId: row.id, revision: row.revision, scope: row.scope, classification: row.classification,
      correlationId: ctx.correlationId, requestId: ctx.requestId, data: { status: row.review_state } });
  }
}
