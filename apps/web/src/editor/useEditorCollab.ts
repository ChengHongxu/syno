/**
 * 编辑器协作层 Hook：管理 Y.Doc 生命周期、IndexedDB 本地离线镜像、
 * HocuspocusProvider 连接、awareness 在线状态、协同光标绑定、只读权限与落库状态。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import { HocuspocusProvider } from "@hocuspocus/provider";
import * as Y from "yjs";
import { authHeaders, getPrincipalId, getPrincipalSelf } from "../lib/api.ts";
import { openLocalMirror, type LocalMirror } from "./offline.ts";
import {
  createCollabCursorPlugin,
  yCursorPluginKey,
  type CollabAwareness,
} from "./collab-field.ts";

export type ConnStatus = "connecting" | "connected" | "error";

/**
 * 保存状态。
 *
 * 「连接着」和「已经落库」是两件事：WebSocket 连着只说明改动到了服务端内存，
 * 服务端按 debounce 才投影进数据库。状态条必须分开说。
 */
export type SaveState = "idle" | "saving" | "saved" | "failed";

export interface SyncBadge {
  label: string;
  tone: "muted" | "warn" | "danger";
}

/** awareness 上对外可见的在线主体条目。 */
export interface PresenceEntry {
  principalId: string;
  kind: "human" | "agent" | "service";
  displayName: string;
  /** 当前活动：编辑 = 正在写入，只在线 = 正在查看。 */
  activity: "viewing" | "editing";
  nodeId?: string | null;
  op?: string;
  summary?: string;
  sessionId?: string | null;
  steps?: Array<{ op: string; summary: string; at: string }>;
}

export interface ExternalDocUpdatedPayload {
  editorId?: string;
  editorKind?: "human" | "agent" | "service";
  editorName?: string;
  changeId?: string;
  sessionId?: string | null;
  touchedBlocks?: number;
  rationale?: string | null;
}

/**
 * 仅在非静默同步态展示简洁中文徽标；静默已同步态返回 null（不渲染无解释绿点）。
 */
export function resolveSyncBadge(
  loadError: string | null,
  status: ConnStatus,
  localReady: boolean,
  save: SaveState,
): SyncBadge | null {
  if (loadError) return { label: "无法打开", tone: "danger" };
  if (status === "connecting") return { label: "连接中…", tone: "warn" };
  if (status === "error") {
    return localReady
      ? { label: "已离线", tone: "warn" }
      : { label: "已离线", tone: "danger" };
  }
  if (save === "saving") return { label: "同步中…", tone: "muted" };
  if (save === "failed") return { label: "同步失败，重试中", tone: "danger" };
  return null;
}

export interface UseEditorCollabOptions {
  nodeId: string;
  token: string;
  readOnlyRef: React.RefObject<boolean>;
  onPresenceChange?: (present: PresenceEntry[]) => void;
  onProposalUpdated: () => void;
  onExternalDocUpdated: (payload: ExternalDocUpdatedPayload) => void;
  onExternalMetaUpdated: (editorId?: string) => void;
  onSaved: () => void;
}

export function useEditorCollab({
  nodeId,
  token,
  readOnlyRef,
  onPresenceChange,
  onProposalUpdated,
  onExternalDocUpdated,
  onExternalMetaUpdated,
  onSaved,
}: UseEditorCollabOptions) {
  const [ydoc] = useState(() => new Y.Doc());
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [localReady, setLocalReady] = useState(false);
  const [serverReadOnly, setServerReadOnly] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [persistedVersion, setPersistedVersion] = useState(0);
  const [docAgents, setDocAgents] = useState<PresenceEntry[]>([]);
  const [awareness, setAwareness] = useState<CollabAwareness | null>(null);

  const savedTimer = useRef<number | undefined>(undefined);
  const providerRef = useRef<HocuspocusProvider | null>(null);
  const mirrorRef = useRef<LocalMirror | null>(null);
  const clearMcpAgentRef = useRef<((principalId: string) => void) | null>(null);

  const onPresenceChangeRef = useRef(onPresenceChange);
  onPresenceChangeRef.current = onPresenceChange;
  const onProposalUpdatedRef = useRef(onProposalUpdated);
  onProposalUpdatedRef.current = onProposalUpdated;
  const onExternalDocUpdatedRef = useRef(onExternalDocUpdated);
  onExternalDocUpdatedRef.current = onExternalDocUpdated;
  const onExternalMetaUpdatedRef = useRef(onExternalMetaUpdated);
  onExternalMetaUpdatedRef.current = onExternalMetaUpdated;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  useEffect(() => {
    setServerReadOnly(false);
    setDocAgents([]);
    setPersistedVersion(0);
    setLoadError(null);
  }, [nodeId]);

  // 本地镜像：先打开 IndexedDB 副本，再建协作连接，防止旧本地增量晚到导致闪回旧版本
  useEffect(() => {
    let cancelled = false;
    let mirror: LocalMirror | null = null;
    setLocalReady(false);

    getPrincipalId(token)
      .then(async (principalId) => {
        if (cancelled) return;
        mirror = openLocalMirror(principalId, nodeId, ydoc);
        mirrorRef.current = mirror;
        await mirror.whenSynced;
        if (!cancelled) setLocalReady(true);
      })
      .catch(() => {
        if (!cancelled) setLocalReady(true);
      });

    return () => {
      cancelled = true;
      mirrorRef.current = null;
      mirror?.destroy();
    };
  }, [nodeId, token, ydoc]);

  useEffect(() => {
    if (!localReady) return;
    let disposed = false;
    const wsUrl = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/collab`;
    const mcpAgents = new Map<string, PresenceEntry & { expiresAt: number }>();
    let emitPresenceFn: (() => void) | null = null;

    const provider = new HocuspocusProvider({
      url: wsUrl,
      name: nodeId,
      document: ydoc,
      token,
      onAuthenticated({ scope }) {
        setServerReadOnly(scope === "readonly");
      },
      onConnect() {
        setStatus("connected");
        // 写入 awareness（含 yCursorPlugin 所需的 user 字段）供远程协作者看到在线状态与实时光标
        getPrincipalSelf(token)
          .then((self) => {
            if (disposed) return;
            const displayName = self.displayName || self.handle || "协作者";
            provider.setAwarenessField("principalId", self.id);
            provider.setAwarenessField("kind", self.kind);
            provider.setAwarenessField("displayName", displayName);
            provider.setAwarenessField("activity", "viewing");
            provider.setAwarenessField("user", {
              name: displayName,
              principalId: self.id,
              kind: self.kind,
            });
          })
          .catch(() => {});

        // 首次连接时同步一次当前文档的活跃 Agent 状态，避免打开文档前刚启动的任务错过首条广播
        fetch(`/api/presence?nodeId=${encodeURIComponent(nodeId)}`, {
          credentials: "include",
          headers: authHeaders(token),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((d: { entries?: Array<PresenceEntry & { expiresAt?: number }> } | null) => {
            if (disposed || !Array.isArray(d?.entries)) return;
            let touched = false;
            for (const entry of d.entries) {
              if (entry.kind !== "agent" || !entry.principalId) continue;
              mcpAgents.set(entry.principalId, {
                principalId: entry.principalId,
                kind: "agent",
                displayName: entry.displayName,
                activity: entry.activity === "editing" ? "editing" : "viewing",
                nodeId: entry.nodeId ?? nodeId,
                op: entry.op,
                summary: entry.summary,
                sessionId: entry.sessionId ?? null,
                steps: Array.isArray(entry.steps) ? entry.steps : undefined,
                expiresAt: typeof entry.expiresAt === "number" ? entry.expiresAt : Date.now() + 15_000,
              });
              touched = true;
            }
            if (touched) emitPresenceFn?.();
          })
          .catch(() => {});
      },
      onStateless({ payload }: { payload: string }) {
        let msg: {
          type?: string;
          principalId?: string;
          editorId?: string;
          editorKind?: "human" | "agent" | "service";
          editorName?: string;
          changeId?: string;
          sessionId?: string | null;
          touchedBlocks?: number;
          rationale?: string | null;
          entry?: {
            principalId?: string;
            displayName?: string;
            activity?: string;
            nodeId?: string | null;
            op?: string;
            summary?: string;
            sessionId?: string | null;
            steps?: Array<{ op: string; summary: string; at: string }>;
            expiresAt?: number;
          };
        };
        try {
          msg = JSON.parse(payload);
        } catch {
          return;
        }
        if (msg.type === "agent-presence" && msg.entry?.principalId && msg.entry.displayName) {
          mcpAgents.set(msg.entry.principalId, {
            principalId: msg.entry.principalId,
            kind: "agent",
            displayName: msg.entry.displayName,
            activity: msg.entry.activity === "editing" ? "editing" : "viewing",
            nodeId: msg.entry.nodeId ?? nodeId,
            op: msg.entry.op,
            summary: msg.entry.summary,
            sessionId: msg.entry.sessionId ?? null,
            steps: Array.isArray(msg.entry.steps) ? msg.entry.steps : undefined,
            expiresAt: typeof msg.entry.expiresAt === "number" ? msg.entry.expiresAt : Date.now() + 15_000,
          });
          emitPresenceFn?.();
          return;
        }
        if (msg.type === "agent-presence-cleared" && msg.principalId) {
          mcpAgents.delete(msg.principalId);
          emitPresenceFn?.();
          return;
        }
        if (msg.type === "proposal-updated") {
          onProposalUpdatedRef.current();
          return;
        }
        if (msg.type === "external-doc-updated") {
          setPersistedVersion((v) => v + 1);
          onExternalDocUpdatedRef.current({
            editorId: msg.editorId,
            editorKind: msg.editorKind,
            editorName: msg.editorName,
            changeId: msg.changeId,
            sessionId: msg.sessionId,
            touchedBlocks: msg.touchedBlocks,
            rationale: msg.rationale,
          });
          return;
        }
        if (msg.type === "external-meta-updated") {
          onExternalMetaUpdatedRef.current(msg.editorId);
          return;
        }
        if (msg.type !== "persisted" && msg.type !== "persist-failed") return;
        setSaveState(msg.type === "persisted" ? "saved" : "failed");
        if (msg.type === "persisted") {
          setPersistedVersion((v) => v + 1);
        }
        window.clearTimeout(savedTimer.current);
        savedTimer.current = window.setTimeout(
          () => setSaveState((cur) => (cur === "saving" ? "saving" : "idle")),
          msg.type === "persisted" ? 2000 : 6000,
        );
      },
      onDisconnect() {
        setStatus("error");
      },
      onStatus({ status: s }) {
        if (s === "connected") setStatus("connected");
        else if (s === "disconnected") setStatus("error");
      },
      onAuthenticationFailed({ reason }) {
        setLoadError(reason && reason !== "permission-denied" ? reason : "没有权限打开这篇文档");
        setStatus("error");
      },
    });

    providerRef.current = provider;
    const providerAwareness = (provider.awareness ?? null) as CollabAwareness | null;
    setAwareness(providerAwareness);

    let lastPresenceSig = "";
    const emitPresence = () => {
      const byId = new Map<string, PresenceEntry>();
      if (providerAwareness) {
        const states = providerAwareness.getStates();
        for (const state of states.values()) {
          const principalId = state["principalId"];
          const kind = state["kind"];
          const displayName = state["displayName"];
          const activity = state["activity"];
          if (typeof principalId === "string" && typeof displayName === "string") {
            byId.set(principalId, {
              principalId,
              kind: kind === "agent" || kind === "service" || kind === "human" ? kind : "human",
              displayName,
              activity: activity === "editing" ? "editing" : "viewing",
            });
          }
        }
      }
      const now = Date.now();
      for (const [id, entry] of mcpAgents.entries()) {
        if (entry.expiresAt <= now) {
          mcpAgents.delete(id);
          continue;
        }
        const prev = byId.get(id);
        if (!prev || entry.activity === "editing" || entry.summary) {
          byId.set(id, {
            principalId: entry.principalId,
            kind: "agent",
            displayName: entry.displayName,
            activity: entry.activity,
            nodeId: entry.nodeId,
            op: entry.op,
            summary: entry.summary,
            sessionId: entry.sessionId,
            steps: entry.steps,
          });
        }
      }
      const list = [...byId.values()];
      const sig = list
        .map(
          (p) =>
            `${p.principalId}:${p.kind}:${p.displayName}:${p.activity}:${p.op ?? ""}:${p.summary ?? ""}:${p.steps?.length ?? 0}`,
        )
        .sort()
        .join("|");
      if (sig === lastPresenceSig) return;
      lastPresenceSig = sig;
      setDocAgents(list.filter((p) => p.kind === "agent"));
      onPresenceChangeRef.current?.(list);
    };
    emitPresenceFn = emitPresence;
    clearMcpAgentRef.current = (principalId: string) => {
      mcpAgents.delete(principalId);
      emitPresence();
    };
    if (providerAwareness) providerAwareness.on("change", emitPresence);
    const sweepTimer = window.setInterval(() => {
      if (mcpAgents.size > 0) emitPresence();
    }, 3000);

    // 本地事务发生时把 activity 升级为 editing；只读模式下不上报 editing
    let editingTimer: number | null = null;
    const markEditing = () => {
      if (readOnlyRef.current) return;
      provider.setAwarenessField("activity", "editing");
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      editingTimer = window.setTimeout(() => {
        provider.setAwarenessField("activity", "viewing");
        editingTimer = null;
      }, 2000);
    };
    ydoc.on("update", markEditing);

    return () => {
      disposed = true;
      clearMcpAgentRef.current = null;
      setAwareness(null);
      window.clearInterval(sweepTimer);
      if (providerAwareness) providerAwareness.off("change", emitPresence);
      ydoc.off("update", markEditing);
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      provider.destroy();
    };
  }, [nodeId, token, ydoc, localReady, readOnlyRef]);

  // 本地改动 → 「保存中」（排除远端 provider 更新与本地 IndexedDB 回灌）
  useEffect(() => {
    const onDocUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === providerRef.current) return;
      if (origin && origin === mirrorRef.current?.persistence) return;
      setSaveState("saving");
      window.clearTimeout(savedTimer.current);
    };
    ydoc.on("update", onDocUpdate);
    return () => {
      ydoc.off("update", onDocUpdate);
    };
  }, [ydoc]);

  useEffect(() => {
    if (saveState === "saved") {
      onSavedRef.current();
    }
  }, [saveState]);

  useEffect(() => () => { window.clearTimeout(savedTimer.current); }, []);

  // StrictMode 安全延迟销毁 Y.Doc，避免重挂前误伤 UndoManager.trackedOrigins
  const pendingYdocDestroyRef = useRef<{ doc: Y.Doc; timer: number } | null>(null);
  useEffect(() => {
    if (pendingYdocDestroyRef.current?.doc === ydoc) {
      window.clearTimeout(pendingYdocDestroyRef.current.timer);
      pendingYdocDestroyRef.current = null;
    }
    return () => {
      const timer = window.setTimeout(() => {
        if (pendingYdocDestroyRef.current?.timer === timer) {
          pendingYdocDestroyRef.current = null;
        }
        ydoc.destroy();
      }, 20);
      pendingYdocDestroyRef.current = { doc: ydoc, timer };
    };
  }, [ydoc]);

  const clearMcpAgent = useCallback((principalId: string) => {
    clearMcpAgentRef.current?.(principalId);
  }, []);

  return {
    ydoc,
    awareness,
    status,
    saveState,
    localReady,
    serverReadOnly,
    loadError,
    setLoadError,
    persistedVersion,
    docAgents,
    clearMcpAgent,
  };
}

/** 将实时多人 / Agent 协同光标插件动态挂接到已就绪的编辑器实例 */
export function useCollabCursors(editor: Editor | null, awareness: CollabAwareness | null): void {
  useEffect(() => {
    if (!editor || editor.isDestroyed || !awareness) return;
    const plugin = createCollabCursorPlugin(awareness);
    editor.registerPlugin(plugin);
    return () => {
      if (!editor.isDestroyed) {
        editor.unregisterPlugin(yCursorPluginKey);
      }
    };
  }, [editor, awareness]);
}
