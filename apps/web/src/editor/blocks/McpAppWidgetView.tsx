/**
 * MCP Apps（SEP-1865 io.modelcontextprotocol/ui）沙箱 iframe 宿主组件。
 *
 * 安全基线：
 * 1. iframe 严格仅允许 `sandbox="allow-scripts"`（严禁 `allow-same-origin` / `allow-top-navigation`）；
 * 2. 强制向 `srcDoc` 注入服务端返回的 `<meta http-equiv="Content-Security-Policy" ...>`；
 * 3. `postMessage` 仅接受来自当前 `iframeRef.current.contentWindow` 的 JSON-RPC 2.0 消息；
 * 4. 所有写操作（非只读 op）必须经过上方显式「人工确认横幅」批准后，才携带 `userConfirmed: true` 调用 `mcpApp.invokeOp`。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NodeViewProps } from "@tiptap/react";
import { clampWidgetHeight } from "@syno/editor";
import { callOp, SynoApiError } from "../../lib/api.ts";
import { getInlineDbContext, subscribeInlineDbContext } from "./inlineDatabaseRuntime.ts";
import styles from "./McpAppWidgetView.module.css";

interface McpAppSummary {
  id: string;
  name: string;
  description?: string;
  icon?: string;
  serverUrl?: string;
  server_url?: string;
  uiResourceUri?: string;
  ui_resource_uri?: string;
  allowedOps?: string[];
  allowed_ops?: string[];
  enabled?: boolean;
}

interface FetchUiResponse {
  app: McpAppSummary;
  html: string;
  cspHeader?: string;
  allowedOps?: string[];
}

interface PendingOpConfirmation {
  rpcId: string | number | null;
  op: string;
  input: Record<string, unknown>;
}

const DEFAULT_STRICT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:;";

const READ_ONLY_OP_RE =
  /^(?:search|node\.(?:list|get|query|graph|backlinks|edges|revisions|diff)|space\.list|collection\.query|principal\.(?:list|whoami)|agent\.list|inbox\.summary|automation\.list|automation\.listRuns|template\.list|prompt\.(?:list|render)|mcpApp\.list|appearance\.get)$/;

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function injectCspMeta(html: string, cspHeader: string): string {
  const effectiveCsp = cspHeader.trim() || DEFAULT_STRICT_CSP;
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(effectiveCsp)}" />`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n${metaTag}`);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html([^>]*)>/i, `<html$1><head>${metaTag}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8" />${metaTag}</head><body>${html}</body></html>`;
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
  } | null>(null);
  const [loadingUi, setLoadingUi] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [frameHeight, setFrameHeight] = useState(heightAttr);

  const [pendingConfirm, setPendingConfirm] = useState<PendingOpConfirmation | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);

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
          : Array.isArray(res.app?.allowedOps)
            ? res.app.allowedOps
            : Array.isArray(res.app?.allowed_ops)
              ? res.app.allowed_ops
              : [];
        setUiState({
          app: res.app ?? null,
          html: typeof res.html === "string" ? res.html : "",
          cspHeader: typeof res.cspHeader === "string" ? res.cspHeader : DEFAULT_STRICT_CSP,
          allowedOps: allowed,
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
  }, [ctx.token, appId, paramsJson, picking, reloadTick]);

  const srcDoc = useMemo(() => {
    if (!uiState) return "";
    return injectCspMeta(uiState.html, uiState.cspHeader);
  }, [uiState]);

  const replyToIframe = useCallback(
    (id: string | number | null, payload: { result?: unknown; error?: { code: number; message: string } }) => {
      if (id === null || id === undefined) return;
      const win = iframeRef.current?.contentWindow;
      if (!win) return;
      const msg = payload.error
        ? { jsonrpc: "2.0", id, error: payload.error }
        : { jsonrpc: "2.0", id, result: payload.result };
      // sandbox="allow-scripts" 拥有不透明源（"null"），回复目标窗口须使用 "*"
      win.postMessage(msg, "*");
    },
    [],
  );

  const executeInvokeOp = useCallback(
    async (req: PendingOpConfirmation, userConfirmed: boolean) => {
      try {
        const res = await callOp<Record<string, unknown>>(
          "mcpApp.invokeOp",
          {
            appId,
            op: req.op,
            input: req.input,
            userConfirmed,
          },
          ctx.token,
        );
        if (res && res["requiresConfirmation"] === true && !userConfirmed) {
          setPendingConfirm(req);
          return;
        }
        replyToIframe(req.rpcId, { result: res });
      } catch (err) {
        if (
          !userConfirmed &&
          err instanceof SynoApiError &&
          /confirm|确认/i.test(`${err.code} ${err.message}`)
        ) {
          setPendingConfirm(req);
          return;
        }
        replyToIframe(req.rpcId, {
          error: {
            code: -32000,
            message: err instanceof Error ? err.message : "操作执行失败",
          },
        });
      }
    },
    [appId, ctx.token, replyToIframe],
  );

  // 监听来自隔离沙箱 iframe 的 JSON-RPC 2.0 postMessage
  useEffect(() => {
    if (!appId || picking) return;
    const onMessage = (event: MessageEvent) => {
      if (!iframeRef.current || event.source !== iframeRef.current.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data["jsonrpc"] !== "2.0") return;

      const method = typeof data["method"] === "string" ? data["method"] : "";
      const rpcId =
        typeof data["id"] === "string" || typeof data["id"] === "number" ? data["id"] : null;
      const params =
        data["params"] && typeof data["params"] === "object" && !Array.isArray(data["params"])
          ? (data["params"] as Record<string, unknown>)
          : {};

      if (method === "syno/resize" || method === "ui/size-change") {
        const nextH = clampWidgetHeight(params["height"]);
        setFrameHeight(nextH);
        if (editor.isEditable) {
          updateAttributes({ height: nextH });
        }
        replyToIframe(rpcId, { result: { height: nextH } });
        return;
      }

      if (method === "syno/callOp" || method === "ui/callOp" || method === "tools/call") {
        const op =
          typeof params["op"] === "string"
            ? params["op"].trim()
            : typeof params["name"] === "string"
              ? params["name"].trim()
              : "";
        if (!op) {
          replyToIframe(rpcId, { error: { code: -32602, message: "缺少 op 名称" } });
          return;
        }
        const allowed = uiState?.allowedOps ?? [];
        if (allowed.length > 0 && !allowed.includes(op)) {
          replyToIframe(rpcId, {
            error: { code: -32003, message: `操作 ${op} 不在当前 MCP App 允许列表中` },
          });
          return;
        }
        const rawInput = params["input"] ?? params["arguments"];
        const input =
          rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};

        const req: PendingOpConfirmation = { rpcId, op, input };
        if (READ_ONLY_OP_RE.test(op)) {
          void executeInvokeOp(req, false);
        } else {
          // 所有写操作一律挂起等待人类显式确认
          setPendingConfirm(req);
        }
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [appId, picking, editor.isEditable, updateAttributes, uiState?.allowedOps, replyToIframe, executeInvokeOp]);

  const handleConfirmApprove = async () => {
    if (!pendingConfirm || confirmBusy) return;
    const req = pendingConfirm;
    setConfirmBusy(true);
    try {
      await executeInvokeOp(req, true);
    } finally {
      setConfirmBusy(false);
      setPendingConfirm(null);
    }
  };

  const handleConfirmReject = () => {
    if (!pendingConfirm) return;
    replyToIframe(pendingConfirm.rpcId, {
      error: { code: -32001, message: "用户已拒绝执行写操作" },
    });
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
  const displayName = uiState?.app?.name || titleAttr || "MCP App 组件";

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
          {uiState && (
            <span className={styles.opsBadge}>
              授权操作 {uiState.allowedOps.length} 项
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

      {pendingConfirm && (
        <div className={styles.confirmBanner} role="alert" data-testid="mcp-widget-confirm-banner">
          <div className={styles.confirmTitle}>
            沙箱组件「{displayName}」请求执行写入操作，需要您的人工确认
          </div>
          <div className={styles.confirmMeta}>
            目标操作：<strong>{pendingConfirm.op}</strong>
          </div>
          <pre className={styles.confirmPre}>
            {JSON.stringify(pendingConfirm.input, null, 2)}
          </pre>
          <div className={styles.confirmActions}>
            <button
              type="button"
              className={styles.approveBtn}
              disabled={confirmBusy}
              onClick={() => void handleConfirmApprove()}
            >
              {confirmBusy ? "执行中…" : "批准执行"}
            </button>
            <button
              type="button"
              className={styles.rejectBtn}
              disabled={confirmBusy}
              onClick={handleConfirmReject}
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
                    {app.uiResourceUri ?? app.ui_resource_uri ?? ""}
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
      ) : loadingUi || !uiState ? (
        <div className={styles.stateBox}>正在通过 SEP-1865 协议加载隔离沙箱组件…</div>
      ) : (
        <div className={styles.iframeWrap}>
          <iframe
            ref={iframeRef}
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
