import { useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import { readStoredSpaceId, writeStoredSpaceId } from "../layout/space-scope.ts";
import { clampRailWidth, RAIL_WIDTH_KEY, type NavNode, type SpaceRow } from "../layout/shell/types.ts";
import type { ParsedRoute, Route } from "../router/router.ts";
import { getOpQuery, useOpQuery, type QuerySnapshot } from "./queryStore.ts";

type SpaceList = { spaces: SpaceRow[] };
const NO_SPACES: SpaceRow[] = [];

export function resolveWorkspaceSpace(query: QuerySnapshot<SpaceList>, routeSpaceId?: string, storedSpaceId?: string | null) {
  const spaces = query.data?.spaces ?? NO_SPACES;
  const validatedSpaces = !query.loading && !query.error ? query.data?.spaces : undefined;
  const requestedId = routeSpaceId ?? storedSpaceId;
  // Keep a missing explicit space unresolved until the refreshed list can validate it.
  const space = spaces.find((row) => row.id === requestedId) ?? (routeSpaceId && !validatedSpaces ? undefined : spaces[0]);
  return { spaces, space, validatedSpaces };
}

export async function createWorkspaceSpace(token: string, name: string): Promise<SpaceRow> {
  const { space } = await callOp<{ space: SpaceRow }>("space.create", { name }, token);
  getOpQuery<SpaceList>("space.list", {}, token).updateData((data) =>
    data?.spaces.some((row) => row.id === space.id) ? data : { spaces: [...(data?.spaces ?? NO_SPACES), space] },
  );
  return space;
}

export function normalizeWorkspaceRoute(route: ParsedRoute, spaces: SpaceRow[], node?: Pick<NavNode, "spaceId"> | null): Route | undefined {
  if (!("spaceId" in route) || !route.spaceId || spaces.some((space) => space.id === route.spaceId)) return;
  const spaceId = spaces[0]?.id;
  if (route.kind === "page") {
    if (node === undefined) return;
    if (node?.spaceId && spaces.some((space) => space.id === node.spaceId)) return { ...route, spaceId: node.spaceId };
    if (node) return { kind: "shortPage", nodeId: route.nodeId, blockId: route.blockId, panel: route.panel };
    return { kind: "home" };
  }
  if (route.kind === "home" || route.kind === "graph" || route.kind === "inbox") return { ...route, spaceId: undefined };
  if (route.kind === "space") return spaceId ? { kind: "space", spaceId } : { kind: "home" };
  if (route.kind === "spaceSettings") {
    return spaceId ? { ...route, spaceId } : { kind: "settings", section: route.section };
  }
  return { ...route, spaceId };
}

export function useWorkspaceStore(token: string, routeSpaceId?: string) {
  const workspaceQuery = useOpQuery<{ name: string }>("workspace.get", {}, token);
  const spacesQuery = useOpQuery<SpaceList>("space.list", {}, token);
  const [storedSpaceId, setStoredSpaceId] = useState(readStoredSpaceId);
  const { spaces, space, validatedSpaces } = resolveWorkspaceSpace(spacesQuery, routeSpaceId, storedSpaceId);
  const spaceId = space?.id ?? null;
  useEffect(() => {
    if (!spaceId) return;
    setStoredSpaceId(spaceId);
    writeStoredSpaceId(spaceId);
  }, [spaceId]);

  const [railCollapsed, setRailCollapsed] = useState(() => localStorage.getItem("syno.railCollapsed") === "true");
  const [railWidth, setRailWidth] = useState(() => clampRailWidth(Number(localStorage.getItem(RAIL_WIDTH_KEY))));
  useEffect(() => { localStorage.setItem("syno.railCollapsed", String(railCollapsed)); }, [railCollapsed]);
  useEffect(() => { localStorage.setItem(RAIL_WIDTH_KEY, String(railWidth)); }, [railWidth]);

  return {
    spaces,
    workspaceName: workspaceQuery.data?.name?.trim() || "同知",
    spaceId,
    spaceName: space?.name ?? "空间",
    validatedSpaces,
    spacesError: spacesQuery.error,
    refreshSpaces: spacesQuery.refresh,
    railCollapsed,
    setRailCollapsed,
    railWidth,
    setRailWidth,
  };
}
