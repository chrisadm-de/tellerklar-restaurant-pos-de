"use client";

import type { CreateInvoiceDto, InvoiceDto } from "@tellerklar-restaurant/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export type { InvoiceDto };

export function useInvoices(branchId: string | null) {
  return useQuery({
    queryKey: ["invoices", branchId],
    queryFn: () => api.get<InvoiceDto[]>(`/invoices?branchId=${branchId}`),
    enabled: !!branchId,
  });
}

export function useIssueInvoice(branchId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (dto: CreateInvoiceDto) =>
      api.post<InvoiceDto>(`/invoices?branchId=${branchId}`, dto),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["invoices", branchId] }),
  });
}

export function useMarkInvoicePaid(branchId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      api.patch<InvoiceDto>(`/invoices/${id}/paid?branchId=${branchId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["invoices", branchId] }),
  });
}

/** Downloads the XRechnung XML — the API replies with raw XML, not JSON. */
export async function downloadXrechnung(branchId: string, id: string, fileName: string) {
  const res = await fetch(`/api/v1/invoices/${id}/xrechnung?branchId=${branchId}`, {
    credentials: "include",
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = await res.json();
      if (body?.message) msg = body.message;
    } catch {
      /* not JSON */
    }
    throw new Error(msg);
  }
  const xml = await res.text();
  const blob = new Blob([xml], { type: "application/xml" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

export function useSendInvoiceEmail(branchId: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, to }: { id: string; to: string }) =>
      api.post<{ sent: true; recipient: string }>(`/invoices/${id}/email?branchId=${branchId}`, {
        branchId: branchId ?? "",
        to,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["invoices", branchId] }),
  });
}
