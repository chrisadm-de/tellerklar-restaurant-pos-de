"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AllergenRevisionDto, AllergenReviewDto, AllergenSettingsDto, AllergenSourceDto, AllergenSummary } from "@tellerklar-restaurant/types";
import { api } from "@/lib/api";

export interface AllergenSettings { enabled: boolean; version: string; reference: string; catalog: { code: string; name: string }[] }
export interface AllergenRecord {
  key: string; name: string; active: boolean; summary: AllergenSummary; fingerprint: string; heads: string[]; reviewHeads: string[]; reasons: string[];
  review: { id: string; reviewedAt: string; nextReviewAt: string | null } | null;
}
export interface AllergenWorkspace { settings: AllergenSettings | null; suppliers: { id: string; name: string }[]; subjects: AllergenRecord[] }
export interface AllergenDetail extends AllergenRecord {
  unknownProvenance: boolean;
  dependencies: { key: string; name: string; kind: string; quantity?: string }[];
  history: { id: string; parentIds: string[]; catalog: { code: string; name: string }[]; catalogVersion: string; sourceScope: string; sources: AllergenSourceDto[]; createdAt: string; createdByName: string; reviews: { id: string; reviewedAt: string; reviewedByName: string; nextReviewAt: string | null }[] }[];
}
const query = (branchId: string) => `branchId=${encodeURIComponent(branchId)}`;
const path = (key: string) => key.split(":").map(encodeURIComponent).join("/");

export function useAllergenWorkspace(branchId: string | null, enabled = true) {
  return useQuery({ queryKey: ["allergens", branchId], queryFn: () => api.get<AllergenWorkspace>(`/allergens?${query(branchId!)}`), enabled: !!branchId && enabled, refetchInterval: 15_000, staleTime: 0 });
}
export function useAllergenDetail(branchId: string, key: string) {
  return useQuery({ queryKey: ["allergens", branchId, key], queryFn: () => api.get<AllergenDetail>(`/allergens/${path(key)}?${query(branchId)}`), refetchInterval: 15_000, staleTime: 0 });
}
export function useAllergenWrite(branchId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (action: { kind: "settings"; data: AllergenSettingsDto } | { kind: "revisions"; key: string; data: AllergenRevisionDto } | { kind: "reviews"; key: string; data: AllergenReviewDto }) => action.kind === "settings"
      ? api.put(`/allergens/settings?${query(branchId)}`, action.data)
      : api.post(`/allergens/${path(action.key)}/${action.kind}?${query(branchId)}`, action.data),
    onSettled: () => client.invalidateQueries({ queryKey: ["allergens", branchId] }),
  });
}
