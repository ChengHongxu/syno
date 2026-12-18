/**
 * 编辑器协作层 Hook：管理 Y.Doc 生命周期、IndexedDB 本地离线镜像、
 * HocuspocusProvider 连接、awareness 在线状态、协同光标绑定、只读权限与落库状态。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from "@hocuspocus/provider";
import { FRAGMENT } from "@syno/editor";
import * as Y from "yjs";
import {
  authEpoch,
  getCachedPrincipalSelf,
  getPrincipalId,
  getPrincipalSelf,
  type PrincipalSelf,
} from "../lib/api.ts";
import { useWorkspacePresence } from "../state/presenceStore.ts";
import {
  clearLocalMirror,
  getHotYDocState,
  isCollabAccessDenied,
  openLocalMirror,
  setHotYDocState,
  type LocalMirror,
} from "./offline.ts";
import {
  createCollabCursorPlugin,
  yCursorPluginKey,
  type CollabAwareness,
} from "./collab-field.ts";

interface SharedCollabSocket {
  url: string;
  token: string;
  epoch: number;
  ws: HocuspocusProviderWebsocket;
  idleTimer: number | null;
}

const SHARED_WS_IDLE_MS = 15_000;
let sharedCollabSocket: SharedCollabSocket | null = null;

/**
 * 按 (wsUrl, token, authEpoch) 复用单条多路复用 Hocuspocus WebSocket：
 * 切换文档时跳过 TCP + WS 握手，直接在新文档上发鉴权与同步帧；
 * 退出登录（authEpoch 递增）时立即销毁旧连接，避免 cookie 会话串号；
 * 若所有文档都已卸载，15 秒宽限期后自动断开以防空连接触发 30 秒心跳重连循环。
 */
function acquireSharedSocket(
  wsUrl: string,
  token: string,
  docName: string,
): HocuspocusProviderWebsocket | null {
  if (
    sharedCollabSocket &&
    (sharedCollabSocket.url !== wsUrl ||
      sharedCollabSocket.token !== token ||
      sharedCollabSocket.epoch !== authEpoch)
  ) {
    if (sharedCollabSocket.idleTimer !== null) {
      window.clearTimeout(sharedCollabSocket.idleTimer);
    }
    sharedCollabSocket.ws.destroy();
    sharedCollabSocket = null;
  }
  if (!sharedCollabSocket) {
    sharedCollabSocket = {
      url: wsUrl,
      token,
      epoch: authEpoch,
      ws: new HocuspocusProviderWebsocket({ url: wsUrl }),
      idleTimer: null,
    };
  }
  if (sharedCollabSocket.idleTimer !== null) {
    window.clearTimeout(sharedCollabSocket.idleTimer);
    sharedCollabSocket.idleTimer = null;
  }
  if (sharedCollabSocket.ws.configuration.providerMap.has(docName)) {
    return null;
  }
  return sharedCollabSocket.ws;
}

function releaseSharedSocket(ws: HocuspocusProviderWebsocket): void {
  if (!sharedCollabSocket || sharedCollabSocket.ws !== ws) return;
  if (ws.configuration.providerMap.size > 0) return;
  if (sharedCollabSocket.idleTimer !== null) {
    window.clearTimeout(sharedCollabSocket.idleTimer);
  }
  sharedCollabSocket.idleTimer = window.setTimeout(() => {
    if (sharedCollabSocket?.ws === ws && ws.configuration.providerMap.size === 0) {
      ws.destroy();
      sharedCollabSocket = null;
    }
  }, SHARED_WS_IDLE_MS);
}

export type ConnStatus = "connecting" | "connected" | "error";

/**
 * 保存状态。
 *
 * 「连接着」和「已经落库」是两件事：WebSocket 连着只说明改动到了服务端内存，
 * 服务端按 debounce 才投影进数据库。状态条必须分开说。
 */
export type SaveState = "idle" | "saving" | "saved" | "failed";

export function createSlowSyncIndicator(setVisible: (visible: boolean) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (pending: boolean) => {
    if (pending) {
      timer ??= setTimeout(() => setVisible(true), 1200);
    } else if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      setVisible(false);
    }
  };
}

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
  showSlowSync: boolean,
): SyncBadge | null {
  if (loadError) return { label: "无法打开", tone: "danger" };
  if (status === "connecting") return { label: "连接中…", tone: "warn" };
  if (status === "error") {
    return localReady
      ? { label: "已离线", tone: "warn" }
      : { label: "已离线", tone: "danger" };
  }
  if (save === "failed") return { label: "同步失败，重试中", tone: "danger" };
  if (showSlowSync) return { label: "同步中…", tone: "muted" };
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
  const [ydoc] = useState(() => {
    const doc = new Y.Doc();
    const cachedSelf = getCachedPrincipalSelf(token);
    const syncId = cachedSelf?.id;
    if (syncId) {
      const hot = getHotYDocState(syncId, nodeId);
      if (hot) {
        try {
          Y.applyUpdate(doc, hot, "local-cache");
        } catch {
          // 忽略损坏的热缓存，退回 IndexedDB / WS
        }
      }
    }
    return doc;
  });
  const [status, setStatus] = useState<ConnStatus>("connecting");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [showSlowSync, setShowSlowSync] = useState(false);
  const [localReady, setLocalReady] = useState(() => ydoc.getXmlFragment(FRAGMENT).length > 0);
  const [synced, setSynced] = useState(() => ydoc.getXmlFragment(FRAGMENT).length > 0);
  const [accessDenied, setAccessDenied] = useState(false);
  const accessDeniedRef = useRef(false);
  const pendingMirrorClear = useRef<{ nodeId: string; epoch: number } | null>(null);
  const [serverReadOnly, setServerReadOnly] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [persistedVersion, setPersistedVersion] = useState(0);
  const [liveAgents, setLiveAgents] = useState<PresenceEntry[]>([]);
  const workspacePresence = useWorkspacePresence(token);
  const [clearedAgents, setClearedAgents] = useState<ReadonlySet<string>>();
  useEffect(() => { setClearedAgents(undefined); }, [workspacePresence, nodeId]);
  const hideAgent = useCallback((principalId: string) => {
    setClearedAgents((ids) => new Set([...(ids ?? []), principalId]));
  }, []);
  const docAgents = useMemo(() => {
    const entries = new Map<string, PresenceEntry>();
    for (const entry of workspacePresence) {
      if (entry.kind === "agent" && !clearedAgents?.has(entry.principalId) && (!entry.nodeId || entry.nodeId === nodeId)) {
        entries.set(entry.principalId, entry);
      }
    }
    for (const entry of liveAgents) entries.set(entry.principalId, entry);
    return [...entries.values()];
  }, [clearedAgents, liveAgents, nodeId, workspacePresence]);
  const [awareness, setAwareness] = useState<CollabAwareness | null>(null);

  const savedTimer = useRef<number | undefined>(undefined);
  const providerRef = useRef<HocuspocusProvider | null>(null);
  const mirrorRef = useRef<LocalMirror | null>(null);
  const principalIdRef = useRef<string>("");
  const mirrorReadyRef = useRef<Promise<void>>(Promise.resolve());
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
    setLiveAgents([]);
    setPersistedVersion(0);
    setLoadError(null);
    setAccessDenied(false);
    accessDeniedRef.current = false;
    setSynced(ydoc.getXmlFragment(FRAGMENT).length > 0);
  }, [nodeId, ydoc]);

  // 本地镜像与远程 WS 协作：热缓存命中 0ms 首帧即出内容；
  // 冷刷新时给 IndexedDB 最多 40ms 先行窗口，命中本地副本可免除全量 375KB 收发
  useEffect(() => {
    let cancelled = false;
    let mirror: LocalMirror | null = null;
    const hasHotContent = ydoc.getXmlFragment(FRAGMENT).length > 0;
    if (!hasHotContent) setLocalReady(false);

    let resolveMirrorGate: (() => void) | null = null;
    mirrorReadyRef.current = hasHotContent
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          resolveMirrorGate = resolve;
          window.setTimeout(resolve, 40);
        });

    const openForPrincipal = (principalId: string) => {
      const pending = pendingMirrorClear.current;
      if (pending?.nodeId === nodeId && pending.epoch === authEpoch) {
        void clearLocalMirror(principalId, nodeId).catch(() => {});
        return;
      }
      if (cancelled || accessDeniedRef.current) return;
      principalIdRef.current = principalId;
      mirror = openLocalMirror(principalId, nodeId, ydoc);
      mirrorRef.current = mirror;
      void mirror.whenSynced.then(() => {
        resolveMirrorGate?.();
        if (cancelled || accessDeniedRef.current) return;
        setLocalReady(true);
        if (ydoc.getXmlFragment(FRAGMENT).length > 0) {
          setSynced(true);
          setHotYDocState(principalId, nodeId, ydoc);
        }
      });
    };

    const cachedSelf = getCachedPrincipalSelf(token);
    const syncId = cachedSelf?.id;
    if (syncId) {
      openForPrincipal(syncId);
    } else {
      getPrincipalId(token)
        .then(openForPrincipal)
        .catch(() => {
          resolveMirrorGate?.();
          if (!cancelled) setLocalReady(true);
        });
    }

    return () => {
      cancelled = true;
      resolveMirrorGate?.();
      if (principalIdRef.current && pendingMirrorClear.current?.nodeId !== nodeId) {
        setHotYDocState(principalIdRef.current, nodeId, ydoc);
      }
      mirrorRef.current = null;
      mirror?.destroy();
    };
  }, [nodeId, token, ydoc]);

  useEffect(() => {
    let disposed = false;
    let cleanupProvider: (() => void) | null = null;
    const wsUrl = `${window.location.protocol === "https:" ? "wss" : "ws"}://${window.location.host}/collab`;
    const mcpAgents = new Map<string, PresenceEntry & { expiresAt: number }>();
    let emitPresenceFn: (() => void) | null = null;

    const startProvider = () => {
      if (disposed) return;
      const sharedWs = acquireSharedSocket(wsUrl, token, nodeId);
      const updateSlowSync = createSlowSyncIndicator(setShowSlowSync);
      let socketOpen = false;
      const commonConfig = {
        name: nodeId,
        document: ydoc,
        token,
        onOpen() { socketOpen = true; },
        onUnsyncedChanges({ number }: { number: number }) {
          updateSlowSync(socketOpen && number > 0);
        },
        onAuthenticated({ scope }: { scope: string }) {
          setServerReadOnly(scope === "readonly");
          setStatus("connected");
        },
        onSynced({ state }: { state: boolean }) {
          if (state) {
            setSynced(true);
            if (principalIdRef.current && !accessDeniedRef.current) {
              setHotYDocState(principalIdRef.current, nodeId, ydoc);
            }
          }
        },
      onConnect() {
        setStatus("connected");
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
          hideAgent(msg.principalId);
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
        socketOpen = false;
        updateSlowSync(false);
        setStatus("error");
      },
      onStatus({ status: s }: { status: string }) {
        if (s === "connected") setStatus("connected");
        else if (s === "disconnected") setStatus("error");
      },
      onAuthenticationFailed({ reason }: { reason: string }) {
        if (disposed || accessDeniedRef.current) return;
        const explicitDenial = isCollabAccessDenied(reason);
        accessDeniedRef.current = true;
        setAccessDenied(true);
        setSynced(false);
        setLocalReady(false);
        setLoadError(reason && !/^(permission-denied|unauthorized|forbidden)$/i.test(reason)
          ? reason : explicitDenial ? "没有权限打开这篇文档" : "无法打开文档，请稍后重试");
        setStatus("error");
        if (explicitDenial) {
          pendingMirrorClear.current = { nodeId, epoch: authEpoch };
          const principalId = principalIdRef.current || getCachedPrincipalSelf(token)?.id;
          mirrorRef.current?.destroy();
          mirrorRef.current = null;
          if (principalId) void clearLocalMirror(principalId, nodeId).catch(() => {});
        }
        // Detach this document without disconnecting other documents on the shared socket.
        queueMicrotask(() => {
          disposed = true;
          cleanupProvider?.();
          cleanupProvider = null;
        });
      },
    };

    const provider = sharedWs
      ? new HocuspocusProvider({ ...commonConfig, websocketProvider: sharedWs })
      : new HocuspocusProvider({ ...commonConfig, url: wsUrl });

    providerRef.current = provider;
    const providerAwareness = (provider.awareness ?? null) as CollabAwareness | null;
    setAwareness(providerAwareness);

    // 单次原子写入本地 awareness，彻底消除 5 次连续 setAwarenessField 引发的广播风暴
    const applyLocalAwareness = (self: PrincipalSelf) => {
      if (disposed || !provider.awareness) return;
      const displayName = self.displayName || self.handle || "协作者";
      const prev = (provider.awareness.getLocalState() ?? {}) as Record<string, unknown>;
      provider.awareness.setLocalState({
        ...prev,
        principalId: self.id,
        kind: self.kind,
        displayName,
        activity: prev["activity"] === "editing" ? "editing" : "viewing",
        user: {
          name: displayName,
          principalId: self.id,
          kind: self.kind,
        },
      });
    };

    const cachedSelf = getCachedPrincipalSelf(token);
    if (cachedSelf) {
      applyLocalAwareness(cachedSelf);
    } else {
      getPrincipalSelf(token).then(applyLocalAwareness).catch(() => {});
    }

    if (sharedWs) {
      provider.attach();
      setStatus(sharedWs.status === WebSocketStatus.Connected ? "connected" : "connecting");
    } else {
      setStatus("connecting");
    }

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
      setLiveAgents(list.filter((p) => p.kind === "agent"));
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

    // 仅真实本地编辑（排除远端同步、IndexedDB 回灌与外部同步）且从 false→true 转换时上报 editing
    let editingTimer: number | null = null;
    const isEditingRef = { current: false };
    const markEditing = (_update: Uint8Array, origin: unknown) => {
      if (readOnlyRef.current) return;
      if (origin === providerRef.current) return;
      if (origin && origin === mirrorRef.current?.persistence) return;
      if (origin === "external-sync" || origin === "local-cache") return;
      if (!isEditingRef.current) {
        isEditingRef.current = true;
        provider.setAwarenessField("activity", "editing");
      }
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      editingTimer = window.setTimeout(() => {
        isEditingRef.current = false;
        provider.setAwarenessField("activity", "viewing");
        editingTimer = null;
      }, 2000);
    };
    ydoc.on("update", markEditing);

    cleanupProvider = () => {
      socketOpen = false;
      updateSlowSync(false);
      isEditingRef.current = false;
      clearMcpAgentRef.current = null;
      setAwareness(null);
      window.clearInterval(sweepTimer);
      if (providerAwareness) providerAwareness.off("change", emitPresence);
      ydoc.off("update", markEditing);
      if (editingTimer !== null) window.clearTimeout(editingTimer);
      if (principalIdRef.current && pendingMirrorClear.current?.nodeId !== nodeId) {
        setHotYDocState(principalIdRef.current, nodeId, ydoc);
      }
      provider.destroy();
      if (sharedWs) releaseSharedSocket(sharedWs);
    };
    };

    if (ydoc.getXmlFragment(FRAGMENT).length > 0) {
      startProvider();
    } else {
      void mirrorReadyRef.current.then(startProvider);
    }

    return () => {
      disposed = true;
      cleanupProvider?.();
    };
  }, [nodeId, token, ydoc, readOnlyRef, hideAgent]);

  // 本地改动 → 「保存中」（排除远端 provider 更新、本地 IndexedDB/热缓存回灌与外部同步）
  useEffect(() => {
    const onDocUpdate = (_update: Uint8Array, origin: unknown) => {
      if (origin === providerRef.current) return;
      if (origin && origin === mirrorRef.current?.persistence) return;
      if (origin === "external-sync" || origin === "local-cache") return;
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
    hideAgent(principalId);
    clearMcpAgentRef.current?.(principalId);
  }, [hideAgent]);

  return {
    ydoc,
    awareness,
    status,
    saveState,
    showSlowSync,
    localReady,
    synced,
    serverReadOnly,
    accessDenied,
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
