/**
 * 交互式知识图谱弹层（纯 SVG 力导向布局，零额外依赖）。
 *
 * 调用 `node.graph({ spaceId, centerNodeId, depth, limit })`，支持：
 * - 「全局图谱 / 当前页邻域（1~3 跳）」模式切换；
 * - 按类型与复核状态着色、按度数缩放节点半径；
 * - 悬停高亮直连邻居与关联边、搜索实时过滤、拖拽节点、滚轮缩放与画布平移；
 * - 点击节点直接跳转打开目标文档。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ModalShell } from "@syno/ui";
import { callOp } from "../../lib/api.ts";
import { XIcon } from "../../components/icons.tsx";
import styles from "./GraphViewModal.module.css";

interface RawGraphNode {
  id: string;
  title?: string;
  type?: string;
  spaceId?: string;
  space_id?: string;
  reviewState?: string;
  review_state?: string;
  degree?: number;
}

interface RawGraphEdge {
  srcNode?: string;
  src_node?: string;
  dstNode?: string;
  dst_node?: string;
  kind?: string;
}

interface GraphNode {
  id: string;
  title: string;
  type: string;
  spaceId: string;
  reviewState: string;
  degree: number;
}

interface GraphEdge {
  srcNode: string;
  dstNode: string;
  kind: string;
}

interface SimNode extends GraphNode {
  x: number;
  y: number;
  r: number;
}

export interface GraphViewModalProps {
  open: boolean;
  token: string;
  spaceId: string | null;
  activeNodeId: string | null;
  initialMode?: "global" | "local";
  onOpenNode: (nodeId: string) => void;
  onClose: () => void;
}

const VIEW_W = 880;
const VIEW_H = 520;

const REVIEW_LABEL: Record<string, string> = {
  verified: "已验证",
  stale: "已过期",
  draft: "草稿",
};

const TYPE_LABEL: Record<string, string> = {
  doc: "文档",
  collection: "数据库",
  record: "记录",
};

function nodeFillColor(node: GraphNode): string {
  if (node.reviewState === "verified") return "var(--ok)";
  if (node.reviewState === "stale") return "var(--warn)";
  if (node.type === "collection") return "var(--pele-series-6)";
  return "var(--accent)";
}

/** 确定性 Fruchterman-Reingold 力导向布局（纯数学计算，无外部库） */
function computeForceLayout(
  nodes: GraphNode[],
  edges: GraphEdge[],
  centerNodeId: string | null,
): SimNode[] {
  const n = nodes.length;
  if (n === 0) return [];

  const cx = VIEW_W / 2;
  const cy = VIEW_H / 2;
  const baseRadius = Math.min(VIEW_W, VIEW_H) * 0.34;

  const sim: SimNode[] = nodes.map((node, i) => {
    const r = Math.min(18, Math.max(7, 7 + Math.sqrt(Math.max(0, node.degree)) * 2.4));
    if (centerNodeId && node.id === centerNodeId) {
      return { ...node, x: cx, y: cy, r: Math.max(r, 12) };
    }
    const angle = (2 * Math.PI * i) / Math.max(1, n);
    const ring = baseRadius * (0.45 + 0.55 * ((i % 3) / 2));
    return {
      ...node,
      x: cx + Math.cos(angle) * ring,
      y: cy + Math.sin(angle) * ring,
      r,
    };
  });

  if (n === 1) {
    sim[0]!.x = cx;
    sim[0]!.y = cy;
    return sim;
  }

  const indexById = new Map(sim.map((item, idx) => [item.id, idx]));
  const linkPairs: Array<[number, number]> = [];
  for (const edge of edges) {
    const a = indexById.get(edge.srcNode);
    const b = indexById.get(edge.dstNode);
    if (a !== undefined && b !== undefined && a !== b) {
      linkPairs.push([a, b]);
    }
  }

  const area = VIEW_W * VIEW_H;
  const k = Math.sqrt(area / Math.max(4, n)) * 0.62;
  const iterations = Math.min(140, Math.max(60, 40 + n));
  let temp = Math.min(VIEW_W, VIEW_H) * 0.14;
  const dx = new Float64Array(n);
  const dy = new Float64Array(n);

  for (let iter = 0; iter < iterations; iter++) {
    dx.fill(0);
    dy.fill(0);

    // 节点间斥力
    for (let i = 0; i < n; i++) {
      const ni = sim[i]!;
      for (let j = i + 1; j < n; j++) {
        const nj = sim[j]!;
        let vx = ni.x - nj.x;
        let vy = ni.y - nj.y;
        let dist = Math.hypot(vx, vy);
        if (dist < 0.01) {
          vx = (i - j) * 0.5 || 0.5;
          vy = 0.5;
          dist = Math.hypot(vx, vy);
        }
        const force = (k * k) / dist;
        const fx = (vx / dist) * force;
        const fy = (vy / dist) * force;
        dx[i]! += fx;
        dy[i]! += fy;
        dx[j]! -= fx;
        dy[j]! -= fy;
      }
    }

    // 边弹簧引力
    for (const [ai, bi] of linkPairs) {
      const na = sim[ai]!;
      const nb = sim[bi]!;
      const vx = na.x - nb.x;
      const vy = na.y - nb.y;
      const dist = Math.hypot(vx, vy) || 0.01;
      const force = (dist * dist) / k;
      const fx = (vx / dist) * force;
      const fy = (vy / dist) * force;
      dx[ai]! -= fx;
      dy[ai]! -= fy;
      dx[bi]! += fx;
      dy[bi]! += fy;
    }

    // 中心轻引力，避免孤岛漂出视口
    for (let i = 0; i < n; i++) {
      const node = sim[i]!;
      dx[i]! += (cx - node.x) * 0.05;
      dy[i]! += (cy - node.y) * 0.05;
      if (centerNodeId && node.id === centerNodeId) {
        dx[i]! *= 0.25;
        dy[i]! *= 0.25;
      }
      const disp = Math.hypot(dx[i]!, dy[i]!) || 1;
      const step = Math.min(disp, temp);
      node.x = Math.max(36, Math.min(VIEW_W - 36, node.x + (dx[i]! / disp) * step));
      node.y = Math.max(36, Math.min(VIEW_H - 36, node.y + (dy[i]! / disp) * step));
    }

    temp *= 0.96;
  }

  return sim;
}

export default function GraphViewModal({
  open,
  token,
  spaceId,
  activeNodeId,
  initialMode = "global",
  onOpenNode,
  onClose,
}: GraphViewModalProps) {
  const [mode, setMode] = useState<"global" | "local">(() =>
    initialMode === "local" && activeNodeId ? "local" : "global",
  );
  const [depth, setDepth] = useState<number>(2);
  const [search, setSearch] = useState("");
  const [rawNodes, setRawNodes] = useState<GraphNode[]>([]);
  const [edges, setEdges] = useState<GraphEdge[]>([]);
  const [simNodes, setSimNodes] = useState<SimNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [fellBack, setFellBack] = useState(false);
  const canFallback = useRef(true);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const nodeDragRef = useRef<{ id: string; moved: boolean; startClientX: number; startClientY: number } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    if (!open) return;
    canFallback.current = true;
    setFellBack(false);
    setMode(initialMode === "local" && activeNodeId ? "local" : "global");
    setSearch("");
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setHoveredId(null);
  }, [open, initialMode, activeNodeId]);

  const effectiveCenterId = mode === "local" && activeNodeId ? activeNodeId : null;

  const changeMode = (next: typeof mode) => {
    canFallback.current = false;
    setFellBack(false);
    if (mode !== next) setLoading(true);
    setMode(next);
  };

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);

    const payload: Record<string, unknown> = { limit: 150 };
    if (spaceId) payload["spaceId"] = spaceId;
    if (effectiveCenterId) {
      payload["centerNodeId"] = effectiveCenterId;
      payload["depth"] = depth;
    }

    callOp<{ nodes?: RawGraphNode[]; edges?: RawGraphEdge[] }>("node.graph", payload, token)
      .then((res) => {
        if (cancelled) return;
        const normalizedNodes: GraphNode[] = (res.nodes ?? []).map((n) => ({
          id: n.id,
          title: n.title || "无标题",
          type: n.type || "doc",
          spaceId: n.spaceId ?? n.space_id ?? "",
          reviewState: n.reviewState ?? n.review_state ?? "draft",
          degree: typeof n.degree === "number" ? n.degree : 0,
        }));
        const normalizedEdges: GraphEdge[] = (res.edges ?? [])
          .map((e) => ({
            srcNode: e.srcNode ?? e.src_node ?? "",
            dstNode: e.dstNode ?? e.dst_node ?? "",
            kind: e.kind ?? "references",
          }))
          .filter((e) => e.srcNode && e.dstNode);
        if (effectiveCenterId && canFallback.current) {
          canFallback.current = false;
          if (normalizedEdges.length === 0) {
            setFellBack(true);
            setMode("global");
            return;
          }
        }
        setRawNodes(normalizedNodes);
        setEdges(normalizedEdges);
        setSimNodes(computeForceLayout(normalizedNodes, normalizedEdges, effectiveCenterId));
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setRawNodes([]);
        setEdges([]);
        setSimNodes([]);
        setError(err instanceof Error ? err.message : "加载知识图谱失败");
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, token, spaceId, effectiveCenterId, depth]);

  const nodeById = useMemo(() => new Map(simNodes.map((n) => [n.id, n])), [simNodes]);

  const neighborMap = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!map.has(e.srcNode)) map.set(e.srcNode, new Set());
      if (!map.has(e.dstNode)) map.set(e.dstNode, new Set());
      map.get(e.srcNode)!.add(e.dstNode);
      map.get(e.dstNode)!.add(e.srcNode);
    }
    return map;
  }, [edges]);

  const searchMatches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return null;
    const matched = new Set<string>();
    for (const n of simNodes) {
      if (n.title.toLowerCase().includes(q)) matched.add(n.id);
    }
    return matched;
  }, [simNodes, search]);

  const focusedSet = useMemo(() => {
    if (hoveredId) {
      const set = new Set<string>([hoveredId]);
      for (const nb of neighborMap.get(hoveredId) ?? []) set.add(nb);
      return set;
    }
    return searchMatches;
  }, [hoveredId, neighborMap, searchMatches]);

  const hoveredNode = hoveredId ? nodeById.get(hoveredId) ?? null : null;

  const clientToSvg = useCallback(
    (clientX: number, clientY: number) => {
      const svg = svgRef.current;
      if (!svg) return { x: 0, y: 0 };
      const rect = svg.getBoundingClientRect();
      const sx = ((clientX - rect.left) / Math.max(1, rect.width)) * VIEW_W;
      const sy = ((clientY - rect.top) / Math.max(1, rect.height)) * VIEW_H;
      return {
        x: (sx - pan.x) / zoom,
        y: (sy - pan.y) / zoom,
      };
    },
    [pan.x, pan.y, zoom],
  );

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (nodeDragRef.current) {
      const drag = nodeDragRef.current;
      if (Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) > 4) {
        drag.moved = true;
      }
      const pt = clientToSvg(e.clientX, e.clientY);
      setSimNodes((prev) =>
        prev.map((n) => (n.id === drag.id ? { ...n, x: pt.x, y: pt.y } : n)),
      );
      return;
    }
    if (panDragRef.current) {
      const pd = panDragRef.current;
      const svg = svgRef.current;
      const scaleX = svg ? VIEW_W / Math.max(1, svg.clientWidth) : 1;
      const scaleY = svg ? VIEW_H / Math.max(1, svg.clientHeight) : 1;
      setPan({
        x: pd.origX + (e.clientX - pd.startX) * scaleX,
        y: pd.origY + (e.clientY - pd.startY) * scaleY,
      });
    }
  };

  const handlePointerUp = () => {
    panDragRef.current = null;
    nodeDragRef.current = null;
  };

  if (!open) return null;

  return (
    <ModalShell
      open
      onClose={onClose}
      showCloseButton={false}
      className={styles.frame}
      aria-label="知识图谱"
    >
      <div className={styles.modal} data-testid="graph-view-modal">
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h2 className={styles.title}>知识图谱</h2>
            <span className={styles.statsBadge}>
              {rawNodes.length} 个页面 · {edges.length} 条关联
            </span>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭知识图谱"
          >
            <XIcon size={16} />
          </button>
        </div>

        <div className={styles.toolbar}>
          <div className={styles.segmented} role="radiogroup" aria-label="图谱范围">
            <button
              type="button"
              role="radio"
              aria-checked={mode === "global"}
              className={styles.segBtn}
              data-active={mode === "global" ? "true" : undefined}
              onClick={() => changeMode("global")}
            >
              全局图谱
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "local"}
              className={styles.segBtn}
              data-active={mode === "local" ? "true" : undefined}
              disabled={!activeNodeId}
              onClick={() => changeMode("local")}
            >
              当前页邻域
            </button>
          </div>

          {mode === "local" && activeNodeId && (
            <select
              className={styles.select}
              aria-label="邻域跳数"
              value={depth}
              onChange={(e) => setDepth(Number(e.target.value))}
            >
              <option value={1}>1 跳邻域</option>
              <option value={2}>2 跳邻域</option>
              <option value={3}>3 跳邻域</option>
            </select>
          )}

          <input
            type="search"
            className={styles.searchInput}
            placeholder="搜索并高亮节点标题…"
            aria-label="搜索图谱节点"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />

          <div className={styles.zoomControls}>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => setZoom((z) => Math.min(2.5, Number((z + 0.2).toFixed(2))))}
            >
              放大
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.2).toFixed(2))))}
            >
              缩小
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
            >
              重置视角
            </button>
          </div>
        </div>

        <div className={styles.canvasWrap}>
          {loading ? (
            <div className={styles.stateOverlay}>正在生成知识关系图谱…</div>
          ) : error ? (
            <div className={`${styles.stateOverlay} ${styles.errorText}`} role="alert">
              {error}
            </div>
          ) : simNodes.length === 0 ? (
            <div className={styles.stateOverlay}>
              当前范围暂无页面节点或双链关系。在正文中使用 <code>[[</code> 建立页面双向链接即可构建知识图谱。
            </div>
          ) : (
            <svg
              ref={svgRef}
              className={styles.svg}
              viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
              onPointerDown={(e) => {
                if (e.target !== svgRef.current) return;
                panDragRef.current = {
                  startX: e.clientX,
                  startY: e.clientY,
                  origX: pan.x,
                  origY: pan.y,
                };
              }}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={handlePointerUp}
              onWheel={(e) => {
                e.preventDefault();
                const factor = e.deltaY < 0 ? 1.1 : 0.9;
                setZoom((z) => Math.max(0.35, Math.min(3, Number((z * factor).toFixed(3)))));
              }}
            >
              <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
                {edges.map((edge, idx) => {
                  const src = nodeById.get(edge.srcNode);
                  const dst = nodeById.get(edge.dstNode);
                  if (!src || !dst) return null;
                  const isHighlighted =
                    Boolean(hoveredId) &&
                    (edge.srcNode === hoveredId || edge.dstNode === hoveredId);
                  const isDim =
                    focusedSet !== null &&
                    !isHighlighted &&
                    (!focusedSet.has(edge.srcNode) || !focusedSet.has(edge.dstNode));
                  return (
                    <line
                      key={`${edge.srcNode}-${edge.dstNode}-${idx}`}
                      x1={src.x}
                      y1={src.y}
                      x2={dst.x}
                      y2={dst.y}
                      className={styles.edge}
                      data-kind={edge.kind}
                      data-highlight={isHighlighted ? "true" : undefined}
                      data-dim={isDim ? "true" : undefined}
                    />
                  );
                })}

                {simNodes.map((node) => {
                  const isCenter = Boolean(activeNodeId && node.id === activeNodeId);
                  const isDim = focusedSet !== null && !focusedSet.has(node.id);
                  const shortTitle =
                    node.title.length > 16 ? `${node.title.slice(0, 15)}…` : node.title;
                  return (
                    <g
                      key={node.id}
                      className={styles.nodeGroup}
                      data-dim={isDim ? "true" : undefined}
                      transform={`translate(${node.x}, ${node.y})`}
                      onMouseEnter={() => setHoveredId(node.id)}
                      onMouseLeave={() => setHoveredId((cur) => (cur === node.id ? null : cur))}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        nodeDragRef.current = {
                          id: node.id,
                          moved: false,
                          startClientX: e.clientX,
                          startClientY: e.clientY,
                        };
                      }}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (nodeDragRef.current?.moved) return;
                        onClose();
                        onOpenNode(node.id);
                      }}
                    >
                      <circle
                        r={node.r}
                        fill={nodeFillColor(node)}
                        className={styles.nodeCircle}
                        data-center={isCenter ? "true" : undefined}
                      />
                      <text y={node.r + 13} className={styles.nodeLabel}>
                        {shortTitle}
                      </text>
                    </g>
                  );
                })}
              </g>
            </svg>
          )}
        </div>

        <div className={styles.footer}>
          <div className={styles.legend}>
            <span className={styles.legendItem}>
              <span className={`${styles.dot} ${styles.dotDoc}`} />
              <span>文档</span>
            </span>
            <span className={styles.legendItem}>
              <span className={`${styles.dot} ${styles.dotVerified}`} />
              <span>已验证</span>
            </span>
            <span className={styles.legendItem}>
              <span className={`${styles.dot} ${styles.dotStale}`} />
              <span>已过期</span>
            </span>
            <span className={styles.legendItem}>
              <span className={`${styles.dot} ${styles.dotCollection}`} />
              <span>数据库</span>
            </span>
          </div>

          <div className={styles.hoverInfo}>
            {hoveredNode ? (
              <span>
                {hoveredNode.title} · {TYPE_LABEL[hoveredNode.type] ?? hoveredNode.type} ·{" "}
                {REVIEW_LABEL[hoveredNode.reviewState] ?? hoveredNode.reviewState} · 关联度{" "}
                {hoveredNode.degree}
              </span>
            ) : !fellBack && (
              <span>悬停查看关联邻居，拖拽调整布局，点击节点直接打开页面</span>
            )}
          </div>
          {fellBack && !loading && !error && (
            <p className={styles.fallbackHint} role="status">
              当前页暂无关联，已展示全局图谱。在正文输入 <code>[[</code> 可建立双链。
            </p>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
