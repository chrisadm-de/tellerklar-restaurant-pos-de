"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export type FtMode = "byodc" | "cloud";

/** Problems the server reports as stable codes, translated in the page. */
export type FtProblemCode =
  | "COUNTRY_NOT_DE"
  | "URL_INVALID"
  | "CASHBOX_MISSING"
  | "TOKEN_MISSING";

export interface FiskaltrustSettings {
  enabled: boolean;
  mode: FtMode;
  url: string;
  cashboxId: string;
  /** The token itself is never sent to the browser. */
  hasAccessToken: boolean;
  sandbox: boolean;
  posSystemId: string;
  terminalId: string;
  /** "branch" when the values come from this branch's row, "env" for the fallback. */
  source: "branch" | "env";
  problems: FtProblemCode[];
  defaults: { posSystemId: string; terminalId: string; url: string };
}

export interface FiskaltrustStats {
  total: number;
  submitted: number;
  pending: number;
  failed: number;
  mode: FtMode;
  sandbox: boolean;
  enabled: boolean;
  source: "branch" | "env";
}

export interface FiskaltrustHealth {
  enabled: boolean;
  mode: FtMode;
  sandbox: boolean;
  source: "branch" | "env";
  reachable: boolean;
}

export interface FiskaltrustSettingsDto {
  enabled: boolean;
  mode: "BYODC" | "CLOUD";
  url: string;
  cashboxId: string;
  /** Omit or leave empty to keep the stored token. */
  accessToken?: string;
  sandbox: boolean;
  posSystemId: string;
  terminalId: string;
}

const q = (branchId: string) => `branchId=${encodeURIComponent(branchId)}`;

export function useFiskaltrustSettings(branchId: string | null) {
  return useQuery({
    queryKey: ["fiskaltrust", "settings", branchId],
    queryFn: () => api.get<FiskaltrustSettings>(`/fiskaltrust-de/settings?${q(branchId!)}`),
    enabled: !!branchId,
  });
}

export function useFiskaltrustStats(branchId: string | null) {
  return useQuery({
    queryKey: ["fiskaltrust", "stats", branchId],
    queryFn: () => api.get<FiskaltrustStats>(`/fiskaltrust-de/stats?${q(branchId!)}`),
    enabled: !!branchId,
    refetchInterval: 30_000,
  });
}

export function useFiskaltrustActions(branchId: string) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ["fiskaltrust"] });
  return {
    save: useMutation({
      mutationFn: (dto: FiskaltrustSettingsDto) =>
        api.put<FiskaltrustSettings>(`/fiskaltrust-de/settings?${q(branchId)}`, dto),
      onSuccess: refresh,
    }),
    health: useMutation({
      mutationFn: () =>
        api.get<FiskaltrustHealth>(`/fiskaltrust-de/health?${q(branchId)}`),
    }),
    requeue: useMutation({
      mutationFn: (receiptId: string) =>
        api.post<{ requeued: boolean }>(`/fiskaltrust-de/receipts/${encodeURIComponent(receiptId)}/requeue`),
      onSuccess: refresh,
    }),
  };
}
