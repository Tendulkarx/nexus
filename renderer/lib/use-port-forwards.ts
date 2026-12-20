/**
 * Port-forward rules for one SSH session — fetches the current list, then
 * keeps it in sync with backend state changes via portForward:update events.
 */

import { useCallback, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ipc } from "@renderer/lib/ipc";
import type { PortForwardRule, PortForwardType, SavedForwardRule } from "@shared/ipc-contract";

export function usePortForwards(sessionId: string) {
  const [rules, setRules] = useState<PortForwardRule[]>([]);

  useEffect(() => {
    // "" = no session (the Tunnels sidebar showing only a connection's saved tunnels).
    if (!sessionId) return;
    let canceled = false;
    ipc.portForward
      .list({ sessionId })
      .then((list) => {
        if (!canceled) setRules(list);
      })
      // A session that just closed has no forwards; the list stays empty.
      .catch(() => undefined);
    return () => {
      canceled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    return ipc.portForward.onUpdate(({ rule }) => {
      if (rule.sessionId !== sessionId) return;
      setRules((prev) => {
        if (rule.state === "stopped") return prev.filter((r) => r.id !== rule.id);
        const next = prev.filter((r) => r.id !== rule.id);
        next.push(rule);
        return next;
      });
    });
  }, [sessionId]);

  const startForward = useCallback(
    async (params: {
      type: PortForwardType;
      srcHost?: string;
      srcPort: number;
      dstHost?: string;
      dstPort?: number;
    }) => {
      const rule = await ipc.portForward.start({ sessionId, ...params });
      setRules((prev) => [...prev.filter((r) => r.id !== rule.id), rule]);
      return rule;
    },
    [sessionId],
  );

  const stopForward = useCallback(async (id: string) => {
    await ipc.portForward.stop({ id });
    setRules((prev) => prev.filter((r) => r.id !== id));
  }, []);

  return { rules, startForward, stopForward };
}

/**
 * Tunnels saved on a connection (portForward:listSaved), with save and
 * delete. Rules with autoStart start whenever a session of that profile
 * connects (main does that).
 */
export function useSavedForwards(profileId: string | null | undefined) {
  const qc = useQueryClient();
  const queryKey = ["saved-forwards", profileId] as const;
  const query = useQuery({
    queryKey,
    queryFn: () => ipc.portForward.listSaved({ profileId: profileId! }),
    enabled: Boolean(profileId),
  });
  const invalidate = () => qc.invalidateQueries({ queryKey: ["saved-forwards", profileId] });
  const saveMutation = useMutation({
    mutationFn: (rule: SavedForwardRule) => ipc.portForward.saveRule(rule),
    onSuccess: invalidate,
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => ipc.portForward.deleteRule({ id }),
    onSuccess: invalidate,
  });
  return {
    query,
    saved: query.data ?? [],
    saveRule: saveMutation.mutateAsync,
    deleteRule: deleteMutation.mutateAsync,
  };
}
