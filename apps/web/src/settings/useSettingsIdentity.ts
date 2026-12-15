import { useEffect, useState } from "react";
import { callOp, getCacheAccess, getPrincipalSelf } from "../lib/api.ts";

interface SettingsIdentity {
  id: string;
  canManageWorkspace: boolean;
}

type IdentityResult = { token: string; identity?: SettingsIdentity; error?: boolean };

export function useSettingsIdentity(token: string) {
  const [result, setResult] = useState<IdentityResult>();
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    void getPrincipalSelf(token).then(async (principal) => {
      if (!active) return;
      let canManageWorkspace = false;
      if (principal.kind === "human") {
        const workspaceId = getCacheAccess(token)?.workspaceId;
        if (!workspaceId) throw new Error("无法确认当前工作区");
        const { grants } = await callOp<{ grants: Array<{ relation: string }> }>("grant.list", {
          object: `workspace:${workspaceId}`,
          subject: `principal:${principal.id}`,
        }, token);
        canManageWorkspace = grants.some((grant) => grant.relation === "owner");
      }
      if (active) setResult({ token, identity: { id: principal.id, canManageWorkspace } });
    }).catch(() => {
      if (active) setResult({ token, error: true });
    });
    return () => { active = false; };
  }, [token, attempt]);

  const current = result?.token === token ? result : undefined;
  return {
    identity: current?.identity,
    error: current?.error,
    retry() {
      setResult(undefined);
      setAttempt((value) => value + 1);
    },
  };
}
