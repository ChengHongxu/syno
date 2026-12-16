import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Button, IconButton, SpaceFilterControl } from "@syno/ui";
import type { SpaceFilterOption } from "@syno/ui";
import { XIcon } from "../../components/icons.tsx";
import { useOpQuery } from "../../state/queryStore.ts";
import { appendOrphanRings, computeFitView, computeGraphLayout, isOrphan, NODE_HALO, placeGraphLabels, shouldShowLabel } from "./graphLayout.ts";
import type { GraphLayoutEdge, GraphLayoutNode, GraphPosition, GraphView } from "./graphLayout.ts";
import styles from "./GraphPage.module.css";

type GraphMode = "global" | "local";
type ModeSelection = GraphMode | "initial-local" | "fallback-global";

export interface GraphPageProps {
  token: string;
  spaceId?: string | null;
  activeNodeId?: string | null;
  initialMode?: GraphMode;
  onOpenNode: (nodeId: string, spaceId: string) => void;
  onClose?: () => void;
}

interface GraphNode extends GraphLayoutNode {
  title: string;
  type: string;
  spaceId: string;
  reviewState: string;
}

interface GraphEdge extends GraphLayoutEdge {
  kind: string;
}

type PositionedNode = GraphNode & GraphPosition;
type Point = Pick<GraphPosition, "x" | "y">;

interface GraphResponse {
  nodes?: Array<Pick<GraphNode, "id"> & Partial<GraphNode> & { space_id?: string; review_state?: string }>;
  edges?: Array<Partial<GraphEdge> & { src_node?: string; dst_node?: string }>;
}

interface Drag {
  layout: PositionedNode[];
  pointerId: number;
  start: Point;
  view: GraphView;
  node: PositionedNode | null;
  moved: boolean;
}

const GRAPH_LIMIT = 300;
const LEGEND = { doc: "文档", verified: "已验证", stale: "已过期", collection: "数据库" };
const MODE_OPTIONS = [
  { value: "global", label: "全局图谱" },
  { value: "local", label: "当前页邻域" },
] as const;

function normalizeGraph(data: GraphResponse | undefined) {
  const nodes: GraphNode[] = (data?.nodes ?? []).map((node) => ({
    id: node.id,
    title: node.title || "无标题",
    type: node.type ?? "doc",
    spaceId: node.spaceId ?? node.space_id ?? "",
    reviewState: node.reviewState ?? node.review_state ?? "draft",
    degree: node.degree ?? 0,
  }));
  const ids = new Set(nodes.map((node) => node.id));
  const edges: GraphEdge[] = (data?.edges ?? []).map((edge) => ({
    srcNode: edge.srcNode ?? edge.src_node ?? "",
    dstNode: edge.dstNode ?? edge.dst_node ?? "",
    kind: edge.kind ?? "references",
  })).filter(({ srcNode, dstNode }) => srcNode !== dstNode && ids.has(srcNode) && ids.has(dstNode));
  return { nodes, edges };
}

function nodeTone(node: GraphNode): keyof typeof LEGEND {
  if (node.type === "collection") return "collection";
  if (node.reviewState === "verified" || node.reviewState === "stale") return node.reviewState;
  return "doc";
}

function zoomAt(view: GraphView, factor: number, { x, y }: Point, fitScale: number): GraphView {
  const scale = Math.min(6, Math.max(Math.min(0.2, fitScale / 2), view.scale * factor));
  const ratio = scale / view.scale;
  return { scale, tx: x - (x - view.tx) * ratio, ty: y - (y - view.ty) * ratio };
}

export function GraphPage(props: GraphPageProps) {
  const routeKey = JSON.stringify([props.token, props.spaceId, props.activeNodeId, props.initialMode]);
  return <GraphWorkspace key={routeKey} {...props} />;
}

export default GraphPage;

function GraphWorkspace({ token, spaceId, activeNodeId, initialMode, onOpenNode, onClose }: GraphPageProps) {
  const titleId = useId();
  const [space, setSpace] = useState(spaceId ?? null);
  const [modeSelection, setModeSelection] = useState<ModeSelection>(initialMode === "local" && activeNodeId ? "initial-local" : "global");
  const mode = modeSelection === "initial-local" ? "local" : modeSelection === "fallback-global" ? "global" : modeSelection;
  const [depth, setDepth] = useState(2);
  const [showOrphans, setShowOrphans] = useState(false);
  const [search, setSearch] = useState("");
  const { data: spaceList } = useOpQuery<{ spaces: SpaceFilterOption[] }>("space.list", {}, token);
  const { data, loading, error, refresh } = useOpQuery<GraphResponse>("node.graph", {
    limit: GRAPH_LIMIT,
    ...(space ? { spaceId: space } : {}),
    ...(mode === "local" ? { centerNodeId: activeNodeId, depth } : {}),
  }, token);

  const graph = useMemo(() => normalizeGraph(data), [data]);
  const core = useMemo(() => computeGraphLayout(graph.nodes, graph.edges, { centerNodeId: activeNodeId }), [graph, activeNodeId]);
  const orphans = useMemo(() => graph.nodes.filter((node) => isOrphan(node, activeNodeId)), [graph.nodes, activeNodeId]);
  const layout = useMemo(() => showOrphans && orphans.length > 0 ? appendOrphanRings(core, orphans) : core, [showOrphans, core, orphans]);
  const hiddenCount = graph.nodes.length - layout.length;
  const graphLoaded = !loading && data !== undefined && !error;
  const awaitingFallback = graphLoaded && modeSelection === "initial-local" && graph.edges.length === 0;
  const graphReady = graphLoaded && !awaitingFallback;

  useEffect(() => {
    if (!graphLoaded || modeSelection !== "initial-local") return;
    setModeSelection((selection) => selection === "initial-local" ? (awaitingFallback ? "fallback-global" : "local") : selection);
  }, [awaitingFallback, graphLoaded, modeSelection]);

  const canvasRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<Drag | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState<{ layout: PositionedNode[]; view: GraphView }>();
  const [fitted, setFitted] = useState<{ layout: PositionedNode[]; nodes: PositionedNode[] }>();
  const [dragged, setDragged] = useState<{ core: PositionedNode[]; positions: Map<string, Point> }>();
  const [hover, setHover] = useState<{ layout: PositionedNode[]; id: string }>();
  const [focus, setFocus] = useState<{ layout: PositionedNode[]; id: string }>();
  const nodes = useMemo(() => dragged?.core === core
    ? layout.map((node) => ({ ...node, ...dragged.positions.get(node.id) }))
    : layout, [dragged, layout, core]);
  const byId = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
  const inspectedId = hover?.layout === layout ? hover.id : focus?.layout === layout ? focus.id : undefined;
  const inspectedNode = inspectedId ? byId.get(inspectedId) : undefined;
  const neighbors = useMemo(() => {
    const ids = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.srcNode === inspectedId) ids.add(edge.dstNode);
      if (edge.dstNode === inspectedId) ids.add(edge.srcNode);
    }
    return ids;
  }, [graph.edges, inspectedId]);

  const term = search.trim().toLowerCase();
  const matches = useMemo(() => term ? graph.nodes.filter((node) => node.title.toLowerCase().includes(term)) : [], [graph, term]);
  const matchesById = useMemo(() => new Set(matches.map((node) => node.id)), [matches]);
  const hiddenMatches = matches.filter((node) => !byId.has(node.id)).length;
  const dimForSearch = matches.length > hiddenMatches;
  const isDim = (id: string) => !matchesById.has(id) && (inspectedId
    ? id !== inspectedId && !neighbors.has(id)
    : dimForSearch);

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const measure = () => setSize({ width: canvas.clientWidth, height: canvas.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  const fitNodes = fitted?.layout === layout ? fitted.nodes : nodes;
  const fit = useMemo(() => computeFitView(fitNodes, size.width, size.height), [fitNodes, size]);
  const view = camera?.layout === layout ? camera.view : fit;
  const hasNodes = graphReady && nodes.length > 0;
  const resetView = () => {
    setFitted({ layout, nodes });
    setCamera(undefined);
  };
  const zoomBy = (factor: number) => {
    const origin = { x: size.width / 2, y: size.height / 2 };
    setCamera((current) => ({ layout, view: zoomAt(current?.layout === layout ? current.view : fit, factor, origin, fit.scale) }));
  };

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg || !hasNodes) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      if (drag.current || event.deltaY === 0) return;
      const rect = svg.getBoundingClientRect();
      const origin = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setCamera((current) => ({ layout, view: zoomAt(current?.layout === layout ? current.view : fit, factor, origin, fit.scale) }));
    };
    svg.addEventListener("wheel", wheel, { passive: false });
    return () => svg.removeEventListener("wheel", wheel);
  }, [fit, hasNodes, layout]);

  const openNode = (node: GraphNode) => onOpenNode(node.id, node.spaceId);

  const startDrag = (event: ReactPointerEvent<SVGElement>, node: PositionedNode | null) => {
    if (!hasNodes || event.button !== 0 || drag.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { layout, pointerId: event.pointerId, start: { x: event.clientX, y: event.clientY }, view, node, moved: false };
  };

  const moveDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    const current = drag.current;
    if (!current || current.layout !== layout || current.pointerId !== event.pointerId) return;
    const dx = event.clientX - current.start.x;
    const dy = event.clientY - current.start.y;
    if (!current.moved && Math.hypot(dx, dy) < 4) return;
    if (!current.moved && current.node && fitted?.layout !== layout) setFitted({ layout, nodes });
    current.moved = true;
    const { node, view: startView } = current;
    if (node) {
      setDragged((previous) => {
        const positions = new Map(previous?.core === core ? previous.positions : undefined);
        positions.set(node.id, { x: node.x + dx / startView.scale, y: node.y + dy / startView.scale });
        return { core, positions };
      });
    } else {
      setCamera({ layout, view: { ...startView, tx: startView.tx + dx, ty: startView.ty + dy } });
    }
  };

  const endDrag = (event: ReactPointerEvent<SVGSVGElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.type === "pointerup" && hasNodes && current.layout === layout && !current.moved && current.node) openNode(current.node);
  };

  const transform = `translate(${view.tx} ${view.ty}) scale(${view.scale})`;
  const labels = hasNodes ? placeGraphLabels(nodes, view, size.width, size.height, (node) => {
    const isFocused = node.id === inspectedId;
    const isCenter = node.id === activeNodeId;
    const isNeighbor = neighbors.has(node.id);
    const isSearchMatch = matchesById.has(node.id);
    if (!shouldShowLabel({ scale: view.scale, degree: node.degree, isCenter, isFocused, isNeighbor, isSearchMatch })) return Infinity;
    if (isSearchMatch) return isFocused ? 0 : 1;
    if (isFocused) return 2;
    if (isCenter) return 3;
    if (isNeighbor) return 4;
    return isDim(node.id) ? 6 : 5;
  }) : [];

  return (
    <section className={styles.page} aria-labelledby={titleId} data-testid="graph-page">
      <header className={styles.header}>
        <div className={styles.heading}>
          <h1 id={titleId}>知识图谱</h1>
          <div className={styles.stats} role="status">
            {modeSelection === "fallback-global" && <span>当前页暂无关联，已切换到全局图谱。</span>}
            {graphReady && (
              <>
                <span>显示 {nodes.length} / 共 {graph.nodes.length} 个页面 · {graph.edges.length} 条关联</span>
                {hiddenCount > 0 && <span>默认隐藏 {hiddenCount} 个无可见关联的页面，仍保留在空间中</span>}
                {graph.nodes.length === GRAPH_LIMIT && <span>已达 {GRAPH_LIMIT} 个页面的图谱上限</span>}
              </>
            )}
          </div>
          {onClose && (
            <IconButton type="button" size="sm" className={styles.close} aria-label="关闭知识图谱" onClick={onClose}>
              <XIcon size={16} />
            </IconButton>
          )}
        </div>
        <div className={styles.spaces}>
          <SpaceFilterControl spaces={spaceList?.spaces ?? []} value={space} onChange={(nextSpace) => {
            if (nextSpace === space) return;
            setModeSelection(mode);
            setSpace(nextSpace);
          }} />
        </div>
        <div className={styles.toolbar}>
          <div className={styles.segmented} role="group" aria-label="图谱范围">
            {MODE_OPTIONS.map(({ value, label }) => (
              <Button key={value} type="button" size="sm" variant="ghost" aria-pressed={mode === value}
                disabled={value === "local" && !activeNodeId} onClick={() => setModeSelection(value)}>
                {label}
              </Button>
            ))}
          </div>
          {mode === "local" && (
            <select className={styles.field} aria-label="邻域跳数" value={depth} onChange={(event) => {
              setModeSelection("local");
              setDepth(Number(event.target.value));
            }}>
              <option value={1}>1 跳邻域</option>
              <option value={2}>2 跳邻域</option>
            </select>
          )}
          <Button type="button" size="sm" variant="secondary" className={styles.orphans} aria-pressed={showOrphans}
            onClick={() => {
              setShowOrphans((current) => !current);
              setCamera(undefined);
              setFitted(undefined);
            }}>
            显示孤立页面 ({graphReady ? orphans.length : "–"})
          </Button>
          <div className={styles.search}>
            <input className={styles.field} type="search" aria-label="搜索图谱节点" placeholder="搜索页面标题"
              value={search} onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing || !graphReady || matches.length !== 1) return;
                event.preventDefault();
                openNode(matches[0]!);
              }} />
            {graphReady && term && (
              <span className={styles.matchCount} role="status">
                {matches.length} 个匹配{hiddenMatches > 0 && ` · ${hiddenMatches} 个隐藏`}
              </span>
            )}
          </div>
          <div className={styles.zoom} role="group" aria-label="图谱视角">
            <Button type="button" size="sm" variant="ghost" aria-label="缩小" title="缩小" disabled={!hasNodes} onClick={() => zoomBy(0.8)}>−</Button>
            <span className={styles.zoomValue} aria-label="缩放比例">{hasNodes ? `${Math.round(view.scale * 100)}%` : "–"}</span>
            <Button type="button" size="sm" variant="ghost" aria-label="放大" title="放大" disabled={!hasNodes} onClick={() => zoomBy(1.25)}>+</Button>
            <Button type="button" size="sm" variant="ghost" disabled={!hasNodes} onClick={resetView}>适应视角</Button>
          </div>
        </div>
      </header>

      <div ref={canvasRef} className={styles.canvas} aria-busy={loading || undefined}>
        <svg ref={svgRef} className={styles.svg} role="group" aria-label="页面关系画布"
          viewBox={`0 0 ${size.width || 1} ${size.height || 1}`}
          onPointerDown={(event) => startDrag(event, null)} onPointerMove={moveDrag}
          onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
          onDoubleClick={(event) => { if (hasNodes && event.target === event.currentTarget) resetView(); }}>
          {hasNodes && (
            <>
              <g transform={transform}>
                {graph.edges.map((edge) => {
                  const src = byId.get(edge.srcNode);
                  const dst = byId.get(edge.dstNode);
                  if (!src || !dst) return null;
                  const highlight = edge.srcNode === inspectedId || edge.dstNode === inspectedId;
                  const connectsMatches = matchesById.has(src.id) && matchesById.has(dst.id);
                  const dim = !highlight && !connectsMatches && (inspectedId || isDim(src.id) || isDim(dst.id));
                  return (
                    <line key={JSON.stringify([edge.srcNode, edge.dstNode, edge.kind])} className={styles.edge} aria-hidden="true"
                      x1={src.x} y1={src.y} x2={dst.x} y2={dst.y} data-kind={edge.kind}
                      data-highlight={highlight || undefined}
                      data-dim={Boolean(dim) || undefined} />
                  );
                })}
              </g>
              <g className={styles.labels} aria-hidden="true">
                {labels.map((label) => (
                  <text key={label.id} x={label.x} y={label.y} data-dim={isDim(label.id) || undefined}>{label.text}</text>
                ))}
              </g>
              <g transform={transform}>
                {nodes.map((node) => {
                  const tone = nodeTone(node);
                  return (
                    <g key={node.id} className={styles.node} role="button" tabIndex={0}
                      aria-label={`打开${node.title}${tone === "doc" ? "" : `，${LEGEND[tone]}`}`}
                      transform={`translate(${node.x} ${node.y})`} data-tone={tone} data-dim={isDim(node.id) || undefined}
                      onPointerEnter={(event) => { if (event.pointerType !== "touch") setHover({ layout, id: node.id }); }}
                      onPointerLeave={() => setHover((current) => current?.id === node.id ? undefined : current)}
                      onFocus={(event) => {
                        if (!event.currentTarget.matches(":focus-visible")) return;
                        setFocus({ layout, id: node.id });
                        const x = node.x * view.scale + view.tx;
                        const y = node.y * view.scale + view.ty;
                        if (x < 0 || x > size.width || y < 0 || y > size.height) {
                          setCamera({ layout, view: { ...view, tx: size.width / 2 - node.x * view.scale, ty: size.height / 2 - node.y * view.scale } });
                        }
                      }}
                      onBlur={() => setFocus(undefined)}
                      onPointerDown={(event) => { event.stopPropagation(); startDrag(event, node); }}
                      onClick={(event) => { if (event.detail === 0) openNode(node); }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        openNode(node);
                      }}>
                      {(tone === "verified" || tone === "stale") && <circle className={styles.reviewRing} r={node.r + 4} />}
                      <circle className={styles.focusRing} r={node.r + NODE_HALO}
                        data-marked={(node.id === activeNodeId || matchesById.has(node.id)) || undefined} />
                      {tone === "collection" ? (
                        <rect className={styles.dot} x={-node.r} y={-node.r} width={node.r * 2} height={node.r * 2} rx={node.r / 3} />
                      ) : <circle className={styles.dot} r={node.r} />}
                    </g>
                  );
                })}
              </g>
            </>
          )}
        </svg>
        {!graphReady && !error && <div className={styles.message} role="status">正在生成知识图谱…</div>}
        {Boolean(error) && (
          <div className={styles.message} role="alert">
            <span>{error instanceof Error ? error.message : "加载知识图谱失败"}</span>
            <Button type="button" size="sm" onClick={() => void refresh()}>重试</Button>
          </div>
        )}
        {graphReady && !hasNodes && (
          <div className={styles.message} role="status">
            {hiddenCount > 0 ? "此范围内的页面均为孤立页面，可开启显示孤立页面查看。"
              : mode === "local" ? "所选范围内暂无当前页，可切换空间或查看全局图谱。"
                : "所选范围内暂无页面。"}
          </div>
        )}
      </div>

      <footer className={styles.footer}>
        <div className={styles.legend} aria-label="节点图例" role="group">
          {Object.entries(LEGEND).map(([tone, label]) => (
            <span className={styles.legendItem} key={tone}><span data-tone={tone} className={styles.swatch} />{label}</span>
          ))}
        </div>
        {hasNodes && inspectedNode && (
          <div className={styles.nodeInfo}>
            <strong title={inspectedNode.title}>{inspectedNode.title}</strong>
            <span>{LEGEND[nodeTone(inspectedNode)]} · {inspectedNode.degree} 条关联</span>
          </div>
        )}
      </footer>
    </section>
  );
}
