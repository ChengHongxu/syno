import { Button, EmptyState } from "@syno/ui";
import { useEffect, useState, useCallback } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./PluginPanel.module.css";

interface PluginView {
  id: string;
  kind: string;
  name: string;
  slug: string;
  version: string;
  manifest: Record<string, unknown>;
  enabled: boolean;
  installedBy: string;
  createdAt: string;
}

interface McpEndpoint {
  id: string;
  name: string;
  endpointUrl: string;
  transport: string;
  authScheme: string;
  enabled: boolean;
  lastSeenAt: string | null;
  lastError: string | null;
  createdAt: string;
}

type Tab = "plugins" | "mcp";

interface Props {
  token: string;
  onClose: () => void;
  embedded?: boolean;
}

const KIND_LABEL: Record<string, string> = {
  field_type: "字段类型",
  view: "视图",
  template: "模板",
  mcp_tools: "MCP 工具",
};

export default function PluginPanel({ token, onClose, embedded = false }: Props) {
  const [tab, setTab] = useState<Tab>("plugins");
  const [plugins, setPlugins] = useState<PluginView[] | null>(null);
  const [endpoints, setEndpoints] = useState<McpEndpoint[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadPlugins = useCallback(() => {
    callOp<{ plugins: PluginView[] }>("plugin.list", {}, token)
      .then((d) => setPlugins(d.plugins))
      .catch((e) => setError((e as Error)?.message ?? "加载失败"));
  }, [token]);

  const loadEndpoints = useCallback(() => {
    callOp<{ endpoints: McpEndpoint[] }>("mcp.endpointList", {}, token)
      .then((d) => setEndpoints(d.endpoints))
      .catch((e) => setError((e as Error)?.message ?? "加载失败"));
  }, [token]);

  useEffect(() => {
    if (tab === "plugins") loadPlugins();
    else loadEndpoints();
  }, [tab, loadPlugins, loadEndpoints]);

  async function uninstall(pluginId: string) {
    if (!confirm("确认卸载该插件？")) return;
    try {
      await callOp("plugin.uninstall", { pluginId }, token);
      loadPlugins();
    } catch (e: unknown) {
      setError((e as Error)?.message ?? "卸载失败");
    }
  }

  const inner = (
    <div
      className={embedded ? `${styles.panel} ${styles.panelEmbedded}` : styles.panel}
      role={embedded ? "region" : "dialog"}
      aria-label="插件管理"
    >
      <div className={styles.header}>
        <h2 className={styles.title}>插件与外部工具</h2>
        {!embedded && (
          <button className={styles.closeBtn} onClick={onClose} aria-label="关闭">✕</button>
        )}
      </div>

      <div className={styles.tabs}>
          <button className={`${styles.tab} ${tab === "plugins" ? styles.tabActive : ""}`} onClick={() => setTab("plugins")}>声明式扩展</button>
          <button className={`${styles.tab} ${tab === "mcp" ? styles.tabActive : ""}`} onClick={() => setTab("mcp")}>外部 MCP 端点</button>
        </div>

        {error && <div className={styles.errorBanner}>{error}</div>}

        <div className={styles.body}>
          {tab === "plugins" && (
            <>
              {plugins === null ? (
                <div className={styles.loading}>加载中…</div>
              ) : plugins.length === 0 ? (
                <EmptyState>还未安装任何插件</EmptyState>
              ) : (
                <div className={styles.pluginList}>
                  {plugins.map((p) => (
                    <div key={p.id} className={`${styles.pluginCard} ${!p.enabled ? styles.pluginDisabled : ""}`}>
                      <div className={styles.pluginRow}>
                        <span className={styles.pluginName}>{p.name}</span>
                        <span className={`${styles.kindBadge} ${styles[`kind_${p.kind}`] ?? ""}`}>
                          {KIND_LABEL[p.kind] ?? p.kind}
                        </span>
                        {!p.enabled && <span className={styles.disabledBadge}>已禁用</span>}
                      </div>
                      <div className={styles.pluginMeta}>
                        <span>{p.slug}</span>
                        <span>v{p.version}</span>
                        <span>安装于 {new Date(p.createdAt).toLocaleDateString("zh-CN")}</span>
                      </div>
                      {p.enabled && (
                        <button className={styles.uninstallBtn} onClick={() => uninstall(p.id)}>卸载</button>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <InstallForm token={token} onInstalled={loadPlugins} />
            </>
          )}

          {tab === "mcp" && (
            <>
              {endpoints === null ? (
                <div className={styles.loading}>加载中…</div>
              ) : endpoints.length === 0 ? (
                <EmptyState>还未注册任何外部 MCP 端点</EmptyState>
              ) : (
                <div className={styles.endpointList}>
                  {endpoints.map((e) => (
                    <div key={e.id} className={`${styles.endpointCard} ${!e.enabled ? styles.pluginDisabled : ""}`}>
                      <div className={styles.pluginRow}>
                        <span className={styles.pluginName}>{e.name}</span>
                        <span className={styles.kindBadge}>{e.transport}</span>
                        {!e.enabled && <span className={styles.disabledBadge}>已禁用</span>}
                      </div>
                      <div className={styles.pluginMeta}>
                        <span className={styles.endpointUrl}>{e.endpointUrl}</span>
                        <span>认证: {e.authScheme}</span>
                      </div>
                      {e.lastError && <div className={styles.endpointError}>错误: {e.lastError}</div>}
                      {e.lastSeenAt && <div className={styles.pluginMeta}>最近在线: {new Date(e.lastSeenAt).toLocaleString("zh-CN")}</div>}
                    </div>
                  ))}
                </div>
              )}
              <EndpointForm token={token} onCreated={loadEndpoints} />
            </>
          )}
        </div>
      </div>
  );

  if (embedded) return inner;

  return (
    <div className={styles.overlay} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {inner}
    </div>
  );
}

function InstallForm({ token, onInstalled }: { token: string; onInstalled: () => void }) {
  const [kind, setKind] = useState("field_type");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [version, setVersion] = useState("0.0.1");
  const [manifest, setManifest] = useState("{}");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      let parsed: Record<string, unknown> = {};
      try { parsed = JSON.parse(manifest); }
      catch { throw new Error("manifest 不是合法 JSON"); }
      await callOp("plugin.install", {
        kind, name: name.trim(), slug: slug.trim(), version, manifest: parsed,
      }, token);
      setName(""); setSlug(""); setVersion("0.0.1"); setManifest("{}");
      onInstalled();
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "安装失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>安装插件</h3>
      {err && <div className={styles.errorBanner}>{err}</div>}
      <div className={styles.form}>
        <select className={styles.select} value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="field_type">字段类型</option>
          <option value="view">视图</option>
          <option value="template">模板</option>
          <option value="mcp_tools">MCP 工具</option>
        </select>
        <input className={styles.input} placeholder="名称" value={name} onChange={(e) => setName(e.target.value)} />
        <input className={styles.input} placeholder="slug（如 my-field）" value={slug} onChange={(e) => setSlug(e.target.value)} />
        <input className={styles.input} placeholder="版本" value={version} onChange={(e) => setVersion(e.target.value)} />
        <textarea
          className={styles.textarea}
          placeholder="manifest (JSON)"
          value={manifest}
          onChange={(e) => setManifest(e.target.value)}
          rows={4}
        />
        <Button variant="primary" size="lg" onClick={save} disabled={saving || !name || !slug}>
          {saving ? "安装中…" : "安装"}
        </Button>
      </div>
    </div>
  );
}

function EndpointForm({ token, onCreated }: { token: string; onCreated: () => void }) {
  const [name, setName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [transport, setTransport] = useState("http");
  const [authScheme, setAuthScheme] = useState("bearer");
  const [tokenRef, setTokenRef] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      await callOp("mcp.endpointUpsert", {
        name: name.trim(),
        endpointUrl: endpointUrl.trim(),
        transport,
        authScheme,
        tokenRef: tokenRef.trim() || undefined,
      }, token);
      setName(""); setEndpointUrl(""); setTokenRef("");
      onCreated();
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "注册失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>注册 MCP 端点</h3>
      {err && <div className={styles.errorBanner}>{err}</div>}
      <div className={styles.form}>
        <input className={styles.input} placeholder="端点名称" value={name} onChange={(e) => setName(e.target.value)} />
        <input className={styles.input} placeholder="https://.../mcp" value={endpointUrl} onChange={(e) => setEndpointUrl(e.target.value)} />
        <div className={styles.selectRow}>
          <select className={styles.select} value={transport} onChange={(e) => setTransport(e.target.value)}>
            <option value="http">HTTP</option>
            <option value="stdio_proxy">stdio proxy</option>
          </select>
          <select className={styles.select} value={authScheme} onChange={(e) => setAuthScheme(e.target.value)}>
            <option value="bearer">Bearer</option>
            <option value="oauth">OAuth</option>
            <option value="none">无</option>
          </select>
        </div>
        <input className={styles.input} type="password" placeholder="Bearer Token（可选）" value={tokenRef} onChange={(e) => setTokenRef(e.target.value)} />
        <Button variant="primary" size="lg" onClick={save} disabled={saving || !name || !endpointUrl}>
          {saving ? "注册中…" : "注册"}
        </Button>
      </div>
    </div>
  );
}
