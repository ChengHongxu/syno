/**
 * 工作区设置：MCP Apps（SEP-1865 io.modelcontextprotocol/ui）沙箱扩展注册与管理面板。
 */
import { useState } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { callOp } from "../lib/api.ts";
import { getOpQuery, useOpQuery } from "../state/queryStore.ts";
import { SettingsPanelHeader } from "./SettingsPanelShell.tsx";
import sharedStyles from "./SettingsPanelShared.module.css";
import styles from "./McpAppsPanel.module.css";

interface McpAppExtension {
  id: string;
  name: string;
  description: string;
  icon: string;
  serverUrl: string;
  uiResourceUri: string;
  cspPolicy: {
    connectDomains?: string[];
    resourceDomains?: string[];
  };
  allowedOps: string[];
  enabled: boolean;
}

type McpAppList = { apps: McpAppExtension[] };

const COMMON_ALLOWED_OPS: ReadonlyArray<{ op: string; label: string }> = [
  { op: "node.list", label: "node.list（只读）" },
  { op: "node.get", label: "node.get（只读）" },
  { op: "node.query", label: "node.query（只读）" },
  { op: "node.graph", label: "node.graph（只读）" },
  { op: "search", label: "search（只读）" },
  { op: "template.list", label: "template.list（只读）" },
  { op: "prompt.list", label: "prompt.list（只读）" },
  { op: "node.updateProps", label: "node.updateProps（写入·需确认）" },
  { op: "node.setReviewState", label: "node.setReviewState（写入·需确认）" },
  { op: "node.create", label: "node.create（写入·需确认）" },
];

function parseDomains(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface McpAppsPanelProps {
  token: string;
}

export default function McpAppsPanel({ token }: McpAppsPanelProps) {
  const { data, error: readError, refresh } = useOpQuery<McpAppList>("mcpApp.list", {}, token);
  const apps = data?.apps ?? [];
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [serverUrl, setServerUrl] = useState("builtin://syno");
  const [uiResourceUri, setUiResourceUri] = useState("ui://syno/trust-dashboard");
  const [connectDomains, setConnectDomains] = useState("");
  const [resourceDomains, setResourceDomains] = useState("");
  const [selectedOps, setSelectedOps] = useState<string[]>(["node.list", "node.query", "search"]);
  const [customOp, setCustomOp] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const toggleOp = (op: string) => {
    setSelectedOps((prev) =>
      prev.includes(op) ? prev.filter((item) => item !== op) : [...prev, op],
    );
  };

  const handleAddSample = async () => {
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await callOp(
        "mcpApp.register",
        {
          name: "工作区知识健康仪表盘",
          description: "在文档内查看空间页面、已验证页面与待审批提案的数量",
          icon: "puzzle",
          serverUrl: "builtin://syno",
          uiResourceUri: "ui://syno/trust-dashboard",
          cspPolicy: {},
          allowedOps: ["node.list", "node.query", "node.graph", "search"],
          enabled: true,
        },
        token,
      );
      setNotice("已添加内置示例组件。在任意文档输入 /widget 即可插入。");
      await refresh({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "添加内置示例组件失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !serverUrl.trim() || !uiResourceUri.trim()) {
      setError("请填写名称、服务地址与 ui:// 资源 URI");
      return;
    }
    const extraOps = customOp
      .split(/[,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const allowedOps = [...new Set([...selectedOps, ...extraOps])];
    const cspConnect = parseDomains(connectDomains);
    const cspResource = parseDomains(resourceDomains);

    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await callOp(
        "mcpApp.register",
        {
          name: name.trim(),
          description: description.trim(),
          icon: "puzzle",
          serverUrl: serverUrl.trim(),
          uiResourceUri: uiResourceUri.trim(),
          cspPolicy: {
            ...(cspConnect.length > 0 ? { connectDomains: cspConnect } : {}),
            ...(cspResource.length > 0 ? { resourceDomains: cspResource } : {}),
          },
          allowedOps,
          enabled: true,
        },
        token,
      );
      setName("");
      setDescription("");
      setConnectDomains("");
      setResourceDomains("");
      setCustomOp("");
      setShowForm(false);
      setNotice("已注册 MCP App 沙箱组件");
      await refresh({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "注册 MCP App 失败");
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggle = async (app: McpAppExtension) => {
    setBusyId(app.id);
    setError(null);
    try {
      const { app: updated } = await callOp<{ app: McpAppExtension }>(
        "mcpApp.update", { appId: app.id, enabled: !app.enabled }, token,
      );
      getOpQuery<McpAppList>("mcpApp.list", {}, token).updateData((current) => ({
        apps: (current?.apps ?? apps).map((item) => item.id === updated.id ? updated : item),
      }));
      await refresh({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新组件状态失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (app: McpAppExtension) => {
    setBusyId(app.id);
    setError(null);
    try {
      await callOp("mcpApp.delete", { appId: app.id }, token);
      getOpQuery<McpAppList>("mcpApp.list", {}, token).updateData((current) => ({
        apps: (current?.apps ?? apps).filter((item) => item.id !== app.id),
      }));
      setNotice(`已删除 MCP App「${app.name}」`);
      await refresh({ fresh: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除组件失败");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className={styles.panel} role="region" aria-label="交互式微件（MCP Apps）">
      <div className={styles.body}>
        <SettingsPanelHeader
          title="交互式微件（MCP Apps）"
          description={<>在任意文档输入 <code>/widget</code> 嵌入交互式应用卡片，所有写入动作均需人工确认</>}
          actions={<>
            <button
              type="button"
              className={styles.secondaryBtn}
              data-testid="mcp-app-add-sample"
              disabled={submitting}
              onClick={() => void handleAddSample()}
            >
              添加内置示例组件
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              aria-expanded={showForm}
              onClick={() => setShowForm((v) => !v)}
            >
              {showForm ? "收起表单" : "+ 注册 MCP App"}
            </button>
          </>}
        />

        <details className={sharedStyles.details}>
          <summary>查看沙箱隔离与安全机制</summary>
          <p>
            微件遵循 SEP-1865，在无同源权限的 <code>sandbox="allow-scripts"</code> iframe 内运行。
            CSP 策略限制微件可访问的域名，JSON-RPC 2.0 代理只允许调用注册时授权的操作。
          </p>
        </details>

        {notice && <div className={styles.notice}>{notice}</div>}
        {(error || Boolean(readError)) && (
          <div className={styles.errorBox} role="alert">
            {error ?? (readError instanceof Error ? readError.message : "加载 MCP Apps 失败")}
          </div>
        )}

        {showForm && (
          <form className={styles.formCard} onSubmit={(e) => void handleRegister(e)}>
            <div className={styles.formGrid}>
              <div className={styles.field}>
                <label className={styles.label} htmlFor="mcp-app-name">
                  组件名称
                </label>
                <input
                  id="mcp-app-name"
                  className={styles.input}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：知识可信度看板"
                  required
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="mcp-app-desc">
                  功能说明（可选）
                </label>
                <input
                  id="mcp-app-desc"
                  className={styles.input}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="简述组件用途"
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="mcp-app-server">
                  服务地址（builtin:// 或 https://）
                </label>
                <input
                  id="mcp-app-server"
                  className={styles.input}
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  placeholder="builtin://syno 或 https://mcp.example.com"
                  required
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="mcp-app-uri">
                  UI 资源 URI（必须以 ui:// 开头）
                </label>
                <input
                  id="mcp-app-uri"
                  className={styles.input}
                  value={uiResourceUri}
                  onChange={(e) => setUiResourceUri(e.target.value)}
                  placeholder="ui://syno/workspace-stats"
                  required
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="mcp-app-csp-connect">
                  CSP connectDomains 外联白名单（可选，逗号分隔）
                </label>
                <input
                  id="mcp-app-csp-connect"
                  className={styles.input}
                  value={connectDomains}
                  onChange={(e) => setConnectDomains(e.target.value)}
                  placeholder="https://api.example.com"
                />
              </div>

              <div className={styles.field}>
                <label className={styles.label} htmlFor="mcp-app-csp-res">
                  CSP resourceDomains 图片、字体与样式表域名（可选）
                </label>
                <input
                  id="mcp-app-csp-res"
                  className={styles.input}
                  value={resourceDomains}
                  onChange={(e) => setResourceDomains(e.target.value)}
                  placeholder="https://cdn.example.com"
                />
              </div>

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <span className={styles.label}>允许代理调用的操作白名单（allowedOps）</span>
                <div className={styles.opsPicker}>
                  {COMMON_ALLOWED_OPS.map((item) => {
                    const active = selectedOps.includes(item.op);
                    return (
                      <button
                        key={item.op}
                        type="button"
                        className={styles.opToggle}
                        data-active={active ? "true" : undefined}
                        onClick={() => toggleOp(item.op)}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className={`${styles.field} ${styles.fieldFull}`}>
                <label className={styles.label} htmlFor="mcp-app-custom-op">
                  附加自定义操作名（可选，逗号分隔）
                </label>
                <input
                  id="mcp-app-custom-op"
                  className={styles.input}
                  value={customOp}
                  onChange={(e) => setCustomOp(e.target.value)}
                  placeholder="collection.query, node.backlinks"
                />
              </div>
            </div>

            <div className={styles.actionsRow}>
              <button type="submit" className={styles.primaryBtn} disabled={submitting}>
                {submitting ? "注册中…" : "确认注册"}
              </button>
              <button
                type="button"
                className={styles.smallBtn}
                onClick={() => setShowForm(false)}
              >
                取消
              </button>
            </div>
          </form>
        )}

        {!data ? (
          !readError && <LoadingSkeleton label="正在加载已注册的 MCP Apps…" />
        ) : apps.length === 0 ? (
          <div className={styles.empty}>
            还没有可用的微件。添加内置示例组件后，可在文档中查看空间页面、已验证页面和待审批提案的数量。
          </div>
        ) : (
          <div className={styles.list}>
            {apps.map((app) => (
              <div key={app.id} className={styles.card}>
                <div className={styles.cardTop}>
                  <div className={styles.cardTitleGroup}>
                    <span className={styles.cardTitle}>{app.name}</span>
                    <span
                      className={styles.pill}
                      data-status={app.enabled ? "enabled" : "disabled"}
                    >
                      {app.enabled ? "已启用" : "已停用"}
                    </span>
                  </div>
                  <div className={styles.actionsRow}>
                    <button
                      type="button"
                      className={styles.smallBtn}
                      disabled={busyId === app.id}
                      onClick={() => void handleToggle(app)}
                    >
                      {app.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className={`${styles.smallBtn} ${styles.dangerBtn}`}
                      disabled={busyId === app.id}
                      onClick={() => void handleDelete(app)}
                    >
                      删除
                    </button>
                  </div>
                </div>

                {app.description && <p className={styles.cardDesc}>{app.description}</p>}
                <div className={styles.uriLine}>
                  服务：{app.serverUrl} · 资源：{app.uiResourceUri}
                </div>
                {app.allowedOps.length > 0 && (
                  <div className={styles.chips}>
                    {app.allowedOps.map((op) => (
                      <span key={op} className={styles.opChip}>
                        {op}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
