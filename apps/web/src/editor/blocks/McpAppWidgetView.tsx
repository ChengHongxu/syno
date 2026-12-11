/**
 * MCP Apps（SEP-1865 io.modelcontextprotocol/ui）沙箱 iframe 宿主组件。
 *
 * 安全基线：
 * 1. iframe 严格仅允许 `sandbox="allow-scripts"`（严禁 `allow-same-origin` / `allow-top-navigation`）；
 * 2. 强制向 `srcDoc` 注入服务端返回的 `<meta http-equiv="Content-Security-Policy" ...>`；
 * 3. `postMessage` 仅接受来自当前 `iframeRef.current.contentWindow` 的 JSON-RPC 2.0 消息；
 * 4. 所有写操作（非只读 op）必须经过上方显式「人工确认横幅」批准后，才携带 `userConfirmed: true` 调用 `mcpApp.invokeOp`。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { NodeViewProps } from "@tiptap/react";
import { clampWidgetHeight } from "@syno/editor";
import { callOp, getCacheAccess, SynoApiError } from "../../lib/api.ts";
import { getInlineDbContext, subscribeInlineDbContext } from "./inlineDatabaseRuntime.ts";
import { readThemePref, resolveEffectiveTheme } from "../../lib/theme.ts";
import { buildWidgetDocument, createMcpAppHost, DEFAULT_STRICT_CSP, type WidgetConfirmation } from "./mcp-app-host.ts";
import styles from "./McpAppWidgetView.module.css";

interface McpAppSummary {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  serverUrl?: string;
  uiResourceUri?: string;
  allowedOps?: string[];
  enabled?: boolean;
}

interface FetchUiResponse {
  app: McpAppSummary;
  html: string;
  cspHeader?: string;
  allowedOps?: string[];
}

function parseParamsJson(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export default function McpAppWidgetView({
  node,
  updateAttributes,
  deleteNode,
  selected,
  editor,
}: NodeViewProps) {
  const appId = typeof node.attrs["appId"] === "string" ? node.attrs["appId"] : "";
  const titleAttr = typeof node.attrs["title"] === "string" ? node.attrs["title"] : "MCP App 组件";
  const paramsJson =
    typeof node.attrs["paramsJson"] === "string" ? node.attrs["paramsJson"] : "{}";
  const heightAttr = clampWidgetHeight(node.attrs["height"]);

  const [ctx, setCtx] = useState(() => getInlineDbContext(editor));
  const [apps, setApps] = useState<McpAppSummary[]>([]);
  const [appsLoading, setAppsLoading] = useState(false);
  const [picking, setPicking] = useState(() => !appId);
  const [editingParams, setEditingParams] = useState(false);
  const [draftParams, setDraftParams] = useState(paramsJson);
  const [paramsError, setParamsError] = useState<string | null>(null);

  const [uiState, setUiState] = useState<{
    app: McpAppSummary | null;
    html: string;
    cspHeader: string;
    allowedOps: string[];
    loadKey: string;
  } | null>(null);
  const [loadingUi, setLoadingUi] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [frameHeight, setFrameHeight] = useState(heightAttr);

  const [pendingConfirm, setPendingConfirm] = useState<WidgetConfirmation | null>(null);
  const loadKey = JSON.stringify([ctx.token, appId, paramsJson, reloadTick, picking]);
  const contextRef = useRef(ctx);
  contextRef.current = ctx;
  const resizeRef = useRef<(height: number) => void>(() => {});
  resizeRef.current = (height) => {
    setFrameHeight(height);
    if (editor.isEditable) updateAttributes({ height });
  };

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hostRef = useRef<ReturnType<typeof createMcpAppHost> | null>(null);

  useEffect(() => {
    setFrameHeight(heightAttr);
  }, [heightAttr]);

  useEffect(() => {
    setDraftParams(paramsJson);
  }, [paramsJson]);

  useEffect(() => {
    setCtx(getInlineDbContext(editor));
    return subscribeInlineDbContext(() => {
      setCtx(getInlineDbContext(editor));
    });
  }, [editor]);

  const loadAppList = useCallback(() => {
    if (!ctx.token) return;
    setAppsLoading(true);
    callOp<{ apps?: McpAppSummary[] }>("mcpApp.list", {}, ctx.token)
      .then((res) => {
        const list = Array.isArray(res.apps) ? res.apps : [];
        setApps(list.filter((a) => a.enabled !== false));
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "加载 MCP Apps 列表失败");
      })
      .finally(() => setAppsLoading(false));
  }, [ctx.token]);

  useEffect(() => {
    if (picking || !appId) {
      loadAppList();
    }
  }, [picking, appId, loadAppList]);

  useEffect(() => {
    if (!ctx.token || !appId || picking) return;
    let cancelled = false;
    setLoadingUi(true);
    setError(null);
    setPendingConfirm(null);
    callOp<FetchUiResponse>(
      "mcpApp.fetchUi",
      { appId, params: parseParamsJson(paramsJson) },
      ctx.token,
    )
      .then((res) => {
        if (cancelled) return;
        const allowed = Array.isArray(res.allowedOps)
          ? res.allowedOps
          : res.app.allowedOps ?? [];
        setUiState({
          app: res.app ?? null,
          html: typeof res.html === "string" ? res.html : "",
          cspHeader: typeof res.cspHeader === "string" ? res.cspHeader : DEFAULT_STRICT_CSP,
          allowedOps: allowed,
          loadKey,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setUiState(null);
        setError(err instanceof Error ? err.message : "加载组件沙箱界面失败");
      })
      .finally(() => {
        if (!cancelled) setLoadingUi(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ctx.token, appId, paramsJson, picking, loadKey]);

  const currentUi = uiState?.loadKey === loadKey ? uiState : null;
  const srcDoc = useMemo(() => currentUi ? buildWidgetDocument(currentUi.html, currentUi.cspHeader) : "", [currentUi]);

  useLayoutEffect(() => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow || !currentUi) return;
    const host = createMcpAppHost({
      window: frameWindow,
      appId,
      allowedOps: currentUi.allowedOps,
      remoteTools: Boolean(currentUi.app?.serverUrl && !currentUi.app.serverUrl.startsWith("builtin://")),
      context: () => ({
        theme: resolveEffectiveTheme(readThemePref()),
        locale: navigator.language,
        workspaceId: getCacheAccess(ctx.token)?.workspaceId,
        spaceId: contextRef.current.spaceId,
        nodeId: contextRef.current.nodeId,
      }),
      resize: (height) => resizeRef.current(height),
      invoke: async (request, userConfirmed) => {
        const response = await callOp<{ result: unknown }>("mcpApp.invokeOp", { appId, ...request, userConfirmed }, ctx.token);
        return response.result;
      },
      requiresConfirmation: (error) => error instanceof SynoApiError && error.code === "forbidden" &&
        (error.details as { requiresConfirmation?: boolean } | null)?.requiresConfirmation === true,
      confirm: setPendingConfirm,
    });
    hostRef.current = host;
    const onMessage = (event: MessageEvent) => void host.receive(event);
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
      host.dispose();
      hostRef.current = null;
    };
  }, [appId, ctx.token, currentUi, loadingUi, error]);

  const resolveConfirmation = (approved: boolean) => {
    pendingConfirm?.resolve(approved);
    setPendingConfirm(null);
  };

  const handleSaveParams = () => {
    try {
      const parsed = JSON.parse(draftParams || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setParamsError("参数必须是 JSON 对象，例如 {\"limit\": 10}");
        return;
      }
      setParamsError(null);
      updateAttributes({ paramsJson: JSON.stringify(parsed) });
      setEditingParams(false);
    } catch {
      setParamsError("JSON 格式无效，请检查引号与逗号");
    }
  };

  const editable = editor.isEditable;
  const displayName = currentUi?.app?.name || titleAttr || "MCP App 组件";

  return (
    <div
      className={styles.card}
      data-testid="mcp-app-widget-card"
      data-selected={selected ? "true" : undefined}
      data-block-interactive="true"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.title}>{displayName}</span>
          <span className={styles.sandboxBadge}>隔离沙箱 · SEP-1865</span>
          {currentUi && (
            <span className={styles.opsBadge}>
              授权操作 {currentUi.allowedOps.length} 项
            </span>
          )}
        </div>

        <div className={styles.actions}>
          {appId && !picking && (
            <>
              <button
                type="button"
                className={styles.btn}
                onClick={() => setReloadTick((n) => n + 1)}
              >
                刷新
              </button>
              {editable && (
                <>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => setEditingParams((v) => !v)}
                  >
                    参数
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => setPicking(true)}
                  >
                    切换组件
                  </button>
                </>
              )}
            </>
          )}
          {editable && (
            <button
              type="button"
              className={`${styles.btn} ${styles.dangerBtn}`}
              onClick={() => deleteNode()}
            >
              删除
            </button>
          )}
        </div>
      </div>

      {currentUi && pendingConfirm && (
        <div className={styles.confirmBanner} role="alert" data-testid="mcp-widget-confirm-banner">
          <div className={styles.confirmTitle}>
            沙箱组件「{displayName}」请求执行操作，需要您的人工确认
          </div>
          <div className={styles.confirmMeta}>
            目标操作：<strong>{"op" in pendingConfirm.request ? pendingConfirm.request.op : pendingConfirm.request.tool}</strong>
          </div>
          <pre className={styles.confirmPre}>
            {JSON.stringify("op" in pendingConfirm.request ? pendingConfirm.request.input : pendingConfirm.request.arguments, null, 2)}
          </pre>
          <div className={styles.confirmActions}>
            <button
              type="button"
              className={styles.approveBtn}
              onClick={() => resolveConfirmation(true)}
            >
              批准执行
            </button>
            <button
              type="button"
              className={styles.rejectBtn}
              onClick={() => resolveConfirmation(false)}
            >
              拒绝
            </button>
          </div>
        </div>
      )}

      {editingParams && editable && !picking && (
        <div className={styles.paramsEditor} onKeyDown={(e) => e.stopPropagation()}>
          <textarea
            className={styles.paramsTextarea}
            value={draftParams}
            onChange={(e) => setDraftParams(e.target.value)}
            aria-label="组件 JSON 参数"
            placeholder='{"spaceId": "..."}'
          />
          {paramsError && <div className={styles.errorBox}>{paramsError}</div>}
          <div className={styles.confirmActions}>
            <button type="button" className={styles.approveBtn} onClick={handleSaveParams}>
              保存参数
            </button>
            <button
              type="button"
              className={styles.btn}
              onClick={() => {
                setDraftParams(paramsJson);
                setParamsError(null);
                setEditingParams(false);
              }}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {picking || !appId ? (
        <div className={styles.pickerBody}>
          <div className={styles.pickerIntro}>
            选择一个已注册的 MCP App（SEP-1865）嵌入当前页面，或在「工作区设置 → MCP Apps」中注册新组件。
          </div>
          {appsLoading ? (
            <div className={styles.stateBox}>正在加载可用组件…</div>
          ) : apps.length === 0 ? (
            <div className={styles.stateBox}>
              暂无已启用的 MCP App 组件。请前往「工作区设置 → MCP Apps」添加内置示例组件或注册外部服务。
            </div>
          ) : (
            <div className={styles.appGrid}>
              {apps.map((app) => (
                <button
                  key={app.id}
                  type="button"
                  className={styles.appOption}
                  onClick={() => {
                    updateAttributes({
                      appId: app.id,
                      title: app.name,
                    });
                    setPicking(false);
                  }}
                >
                  <span className={styles.appOptionName}>{app.name}</span>
                  {app.description && (
                    <span className={styles.appOptionDesc}>{app.description}</span>
                  )}
                  <span className={styles.appOptionUri}>
                    {app.uiResourceUri ?? ""}
                  </span>
                </button>
              ))}
            </div>
          )}
          {appId && (
            <div>
              <button type="button" className={styles.btn} onClick={() => setPicking(false)}>
                返回当前组件
              </button>
            </div>
          )}
        </div>
      ) : error ? (
        <div className={styles.errorBox} role="alert">
          {error}
        </div>
      ) : loadingUi || !currentUi ? (
        <div className={styles.stateBox}>正在通过 SEP-1865 协议加载隔离沙箱组件…</div>
      ) : (
        <div className={styles.iframeWrap}>
          <iframe
            key={loadKey}
            ref={iframeRef}
            onLoad={() => { if (hostRef.current?.onLoad()) setPendingConfirm(null); }}
            title={displayName}
            className={styles.iframe}
            style={{ height: `${frameHeight}px` }}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        </div>
      )}
    </div>
  );
}
