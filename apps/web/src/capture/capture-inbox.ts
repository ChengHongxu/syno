import { CAPTURE_INBOX_PROP } from "./capture-params.ts";

export interface InboxCandidate {
  id: string;
  spaceId?: string;
  title?: string;
  type?: string;
  props?: Record<string, unknown>;
}

type InboxCursor = { sortKey: string; id: string };

export function findCaptureInbox(nodes: readonly InboxCandidate[], spaceId: string) {
  return nodes.find((node) => node.type === "doc" && (node.props?.[CAPTURE_INBOX_PROP] === true || node.props?.synoCaptureInbox === true)
    && (!node.spaceId || node.spaceId === spaceId));
}

export async function loadCaptureInbox(
  call: <T>(name: string, body: unknown, token: string) => Promise<T>,
  spaceId: string,
  token: string,
) {
  let after: InboxCursor | undefined;
  for (let page = 0; page < 20; page++) {
    const result = await call<{ nodes: InboxCandidate[]; nextCursor: InboxCursor | null }>(
      "node.list", { spaceId, limit: 200, after, excludeTypes: ["record"] }, token,
    );
    const inbox = findCaptureInbox(result.nodes, spaceId);
    if (inbox || !result.nextCursor) return inbox;
    after = result.nextCursor;
  }
  return undefined;
}
