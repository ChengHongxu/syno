/**
 * 编辑器 Agent 信任与溯源浮层 Hook：
 * 管理作者身份表（AuthorTrace / AuthorGutter）、行内待审提案、块复核/来源更新，
 * 以及 Agent 写入后的 5 秒一键撤销条状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  AuthorTraceKey,
  BLOCK_ID,
  BLOCK_LAST_EDIT,
  BLOCK_NODE_TYPES,
  BLOCK_PROVENANCE,
  inkOwner,
  type AuthorTraceOptions,
} from "@syno/editor";
import { callOp, getPrincipalId } from "../lib/api.ts";
import type { GutterAuthor } from "./AuthorGutter.tsx";
import type { AgentUndoBanner } from "./AgentUndoToast.tsx";
import type { DocProposalItem } from "./InlineSuggestionsLayer.tsx";
import type { ProvenanceInfo } from "./provenanceTypes.ts";
import { scrollToAndFlashBlock } from "./nodelink/NodeLink.tsx";
import type { ExternalDocUpdatedPayload } from "./useEditorCollab.ts";

export interface UseEditorAgentOverlaysOptions {
  nodeId: string;
  token: string;
  embedded: boolean;
  readOnlyRef: React.RefObject<boolean>;
  bodyRef: React.RefObject<HTMLDivElement | null>;
}

export function useEditorAgentOverlays({
  nodeId,
  token,
  embedded,
  readOnlyRef,
  bodyRef,
}: UseEditorAgentOverlaysOptions) {
  const traceRef = useRef<AuthorTraceOptions>({ selfId: "", agentIds: new Set() });
  const [traceVersion, setTraceVersion] = useState(0);
  const [authors, setAuthors] = useState<ReadonlyMap<string, GutterAuthor>>(new Map());
  const authorsRef = useRef(authors);
  authorsRef.current = authors;
  const embeddedRef = useRef(embedded);
  embeddedRef.current = embedded;

  const [openProposals, setOpenProposals] = useState<DocProposalItem[]>([]);
  const [proposalVersion, setProposalVersion] = useState(0);
  const [showInlineSuggestions, setShowInlineSuggestions] = useState(true);
  const [agentUndoBanner, setAgentUndoBanner] = useState<AgentUndoBanner | null>(null);

  useEffect(() => {
    setOpenProposals([]);
    setAgentUndoBanner(null);
    setShowInlineSuggestions(true);
  }, [nodeId]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      getPrincipalId(token),
      callOp<{
        principals: {
          id: string;
          kind: string;
          handle: string;
          displayName: string;
        }[];
      }>("principal.list", {}, token),
    ])
      .then(([selfId, data]) => {
        if (cancelled) return;
        traceRef.current = {
          selfId,
          agentIds: new Set(data.principals.filter((p) => p.kind === "agent").map((p) => p.id)),
        };
        setAuthors(
          new Map(
            data.principals.map((p) => [
              p.id,
              { name: p.displayName || p.handle || "", agent: p.kind === "agent" } satisfies GutterAuthor,
            ]),
          ),
        );
        setTraceVersion((v) => v + 1);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token]);

  // 拉取当前文档的待审提案，供文档内行内建议态渲染
  useEffect(() => {
    if (embedded || !nodeId) {
      setOpenProposals([]);
      return;
    }
    let cancelled = false;
    callOp<{ proposals: DocProposalItem[] }>(
      "proposal.list",
      { status: "open", nodeId, limit: 20 },
      token,
    )
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res.proposals)
          ? res.proposals.filter(
              (p) =>
                p.targetNodeId === nodeId ||
                p.changes.some((ch) => ch.targetNodeId === nodeId),
            )
          : [];
        setOpenProposals(list);
      })
      .catch(() => {
        if (!cancelled) setOpenProposals([]);
      });
    return () => {
      cancelled = true;
    };
  }, [embedded, nodeId, token, proposalVersion]);

  const inlineProposals = useMemo(
    () =>
      openProposals.filter((p) =>
        p.changes.some(
          (ch) =>
            (!ch.targetNodeId || ch.targetNodeId === nodeId) &&
            (ch.blockSuggestions?.length ?? 0) > 0,
        ),
      ),
    [openProposals, nodeId],
  );

  const bumpTraceVersion = useCallback(() => {
    setTraceVersion((v) => v + 1);
  }, []);

  const bumpProposalVersion = useCallback(() => {
    setProposalVersion((v) => v + 1);
  }, []);

  const notifyExternalAgentEdit = useCallback((msg: ExternalDocUpdatedPayload) => {
    setTraceVersion((v) => v + 1);
    if (
      !embeddedRef.current &&
      msg.editorKind === "agent" &&
      msg.editorId &&
      msg.editorId !== traceRef.current.selfId &&
      (msg.changeId || msg.sessionId)
    ) {
      const fallbackName = authorsRef.current.get(msg.editorId)?.name || "Agent";
      setAgentUndoBanner({
        editorName: msg.editorName || fallbackName,
        editorId: msg.editorId,
        changeId: msg.changeId ?? null,
        sessionId: msg.sessionId ?? null,
        touchedBlocks: typeof msg.touchedBlocks === "number" ? msg.touchedBlocks : 0,
        rationale: msg.rationale ?? null,
        seq: Date.now(),
      });
    }
  }, []);

  const syncAuthorTrace = useCallback(
    (editor: Editor | null) => {
      if (!editor || editor.isDestroyed || traceVersion === 0) return;
      editor.view.dispatch(
        editor.state.tr.setMeta(AuthorTraceKey, true).setMeta("addToHistory", false),
      );
    },
    [traceVersion],
  );

  const createMarkBlocksReviewed = useCallback(
    (editor: Editor | null) => (blockIds?: string[]) => {
      if (!editor || editor.isDestroyed || readOnlyRef.current) return;
      const selfId = traceRef.current.selfId;
      if (!selfId) return;
      const targetSet = blockIds && blockIds.length > 0 ? new Set(blockIds) : null;
      const { agentIds } = traceRef.current;
      const tr = editor.state.tr;
      let changed = false;
      editor.state.doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const id = (node.attrs[BLOCK_ID] as string | null) ?? null;
        if (targetSet && (!id || !targetSet.has(id))) return false;
        const owner = inkOwner(node);
        const isPendingAgent = Boolean(
          owner && agentIds.has(owner) && (node.attrs[BLOCK_LAST_EDIT] as string | null) === owner,
        );
        const needsSelfStamp = targetSet
          ? (node.attrs[BLOCK_LAST_EDIT] as string | null) !== selfId
          : isPendingAgent;
        if (needsSelfStamp) {
          tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_LAST_EDIT]: selfId });
          changed = true;
        }
        return false;
      });
      if (changed) {
        editor.view.dispatch(tr);
        setTraceVersion((v) => v + 1);
      }
    },
    [readOnlyRef],
  );

  const createUpdateBlocksProvenance = useCallback(
    (editor: Editor | null) => (blockIds: string[], next: ProvenanceInfo | null) => {
      if (!editor || editor.isDestroyed || readOnlyRef.current || blockIds.length === 0) return;
      const targetSet = new Set(blockIds);
      const tr = editor.state.tr;
      let changed = false;
      editor.state.doc.descendants((node, pos) => {
        if (!BLOCK_NODE_TYPES.has(node.type.name)) return true;
        const id = (node.attrs[BLOCK_ID] as string | null) ?? null;
        if (!id || !targetSet.has(id)) return false;
        tr.setNodeMarkup(pos, undefined, { ...node.attrs, [BLOCK_PROVENANCE]: next });
        changed = true;
        return false;
      });
      if (changed) {
        editor.view.dispatch(tr);
        setTraceVersion((v) => v + 1);
      }
    },
    [readOnlyRef],
  );

  const handleJumpToAgentChange = useCallback(() => {
    const root = bodyRef.current;
    if (!root) return;
    const el =
      root.querySelector<HTMLElement>(".is-agent-pending[data-block-id]") ??
      root.querySelector<HTMLElement>(".is-agent[data-block-id]");
    const bid = el?.getAttribute("data-block-id");
    if (bid) {
      scrollToAndFlashBlock(root, bid);
      return;
    }
    root.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [bodyRef]);

  return {
    traceRef,
    traceVersion,
    bumpTraceVersion,
    authors,
    openProposals,
    setOpenProposals,
    inlineProposals,
    bumpProposalVersion,
    showInlineSuggestions,
    setShowInlineSuggestions,
    agentUndoBanner,
    setAgentUndoBanner,
    notifyExternalAgentEdit,
    syncAuthorTrace,
    createMarkBlocksReviewed,
    createUpdateBlocksProvenance,
    handleJumpToAgentChange,
  };
}
