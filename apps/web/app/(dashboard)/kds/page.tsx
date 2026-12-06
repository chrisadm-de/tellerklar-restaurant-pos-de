"use client";

import { useStaffFormat } from "@/hooks/use-staff-format";
import { useI18n } from "@/lib/i18n/context";
import type { KotStatusDto } from "@tellerklar-restaurant/types";
import { useEffect, useSyncExternalStore } from "react";
import { CloudOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { flushOutbox, outbox } from "@/lib/outbox";
import { isNativeApp } from "@/lib/native";
import { BranchNotice } from "@/components/layout/branch-notice";
import { PerformanceWidget } from "@/components/kds/performance-widget";
import { IncomingOrderCard } from "@/components/kds/incoming-order-card";
import { LiveStatus } from "@/components/kds/live-status";
import { TicketCard } from "@/components/kds/ticket-card";
import { QueryError } from "@/components/ui/query-error";
import { Skeleton } from "@/components/ui/skeleton";
import { hasPermission, useCurrentUser } from "@/hooks/use-auth";
import { useBranch } from "@/hooks/use-branch";
import { useKdsSound } from "@/hooks/use-kds-sound";
import { useKdsIncoming, useKdsStations, useKdsTickets, useKdsTicketsWithPending, type KotTicket } from "@/hooks/use-kds";
import { useKdsStationPreference } from "@/hooks/use-kds-station";
import { useKdsAnnouncements } from "@/hooks/use-kds-announcements";
import { installAudioUnlock } from "@/lib/audio-unlock";
import { resolveStation } from "@/lib/kds-station";
import { cn } from "@/lib/utils";

const COLUMNS: { status: KotStatusDto; label: string }[] = [
  { status: "NEW", label: "New" },
  // Course pacing: tickets waiting to be fired. Only shown when a ticket is
  // actually held, so branch layouts without course pacing look unchanged.
  { status: "HELD", label: "Held" },
  { status: "ACCEPTED", label: "Accepted" },
  { status: "PREPARING", label: "Preparing" },
  { status: "READY", label: "Ready" },
];

export default function KdsPage() {
  const fmt = useStaffFormat();
  const { t: translate } = useI18n();
  const { branchId } = useBranch();
  const { data: me } = useCurrentUser();
  const canAnswer = hasPermission(me?.user, "orders.accept");
  const { data: stations, isError: stationsFailed } = useKdsStations(branchId);
  // The station is a per-device choice (each kitchen screen shows its own), so
  // it is remembered in this browser per branch - see lib/kds-station.ts.
  const pref = useKdsStationPreference(branchId);
  const { active: activeStation, stale, ready } = resolveStation(pref.saved, stations, stationsFailed);
  const canFetch = pref.ready && ready;
  const tickets = useKdsTickets(branchId, activeStation, canFetch);
  const incoming = useKdsIncoming(branchId, canAnswer);
  useKdsSound(branchId);
  useEffect(() => installAudioUnlock(), []);

  const shown = useKdsTicketsWithPending(tickets.data);
  const waiting = useSyncExternalStore(outbox.subscribe, outbox.count, () => 0);
  const refused = useSyncExternalStore(outbox.subscribe, () => outbox.refused().join("\n"), () => "");
  // Fetching failed but an earlier copy is on screen: say how old it is.
  const showingSaved = tickets.isError && !!tickets.data;
  const byStatus = (status: KotStatusDto): KotTicket[] => shown.filter((t) => t.status === status);
  // The Held column only appears when something is actually held, so a board
  // in a restaurant that never uses course pacing is unchanged.
  const columns = COLUMNS.filter((c) => c.status !== "HELD" || byStatus("HELD").length > 0);
  const pendingOrders = incoming.data ?? [];
  // One persistent live region per urgency level. Always mounted (never
  // inserted with text) so screen readers reliably announce updates.
  const announcements = useKdsAnnouncements(branchId, tickets.data, translate);

  return (
    <div className="flex min-h-[calc(100dvh-10rem)] flex-col gap-4 lg:h-[calc(100dvh-8rem)]">
      <div aria-live="polite" aria-atomic="true" className="sr-only" role="status">
        {announcements.polite}
      </div>
      <div aria-live="assertive" aria-atomic="true" className="sr-only" role="alert">
        {announcements.assertive}
      </div>
      <div>
        <h1 className="text-2xl font-semibold sm:text-[32px] tracking-tight text-foreground">
          {translate("Kitchen Display")}
        </h1>
        <p className="text-sm text-muted-foreground">{translate("Live order tickets by station")}</p>
      </div>

      <LiveStatus />

      {stations && stations.length > 0 && (
        <div role="group" aria-label={translate("Station")} className="flex flex-wrap gap-2">
          {[{ id: "", name: translate("All stations") }, ...stations].map((s) => (
            <button
              key={s.id || "all"}
              type="button"
              aria-pressed={s.id === activeStation}
              onClick={() => pref.choose(s.id)}
              className={cn(
                "min-h-11 rounded-full border px-4 text-sm font-medium transition-colors",
                s.id === activeStation
                  ? "border-primary bg-primary text-primary-foreground"
                  : "border-border text-muted-foreground hover:bg-secondary",
              )}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}

      {stale && (
        <p role="status" className="text-xs text-warning">
          {translate("The station saved on this screen no longer exists, so all stations are shown. Pick a station to pin it.")}
        </p>
      )}
      {pref.saveFailed && (
        <p role="alert" className="text-xs text-destructive">
          {translate("This browser blocked saving the choice, so it will reset when the page reloads.")}
        </p>
      )}

      <BranchNotice />

      {isNativeApp() && (showingSaved || waiting > 0) && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-warning/10 px-3 py-2 text-sm text-warning">
          <CloudOff className="h-4 w-4 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            {showingSaved
              ? translate("No connection. Showing tickets from {toLocaleTimeString}. You can keep moving tickets along; printing and rejecting need the connection.", { toLocaleTimeString: new Date(tickets.dataUpdatedAt).toLocaleTimeString(fmt.localeTag, { hour: "2-digit", minute: "2-digit" }) })
              : translate("Sending saved changes…")}
            {waiting > 0 ? (waiting === 1 ? translate(" {waiting} change saved on this phone.", { waiting }) : translate(" {waiting} changes saved on this phone.", { waiting })) : ""}
          </span>
          <Button
            type="button"
            variant="outline"
            className="h-9"
            onClick={() => void flushOutbox().then(() => tickets.refetch())}
          >
            {translate("Send now")}
          </Button>
        </div>
      )}
      {refused && (
        <div role="alert" className="flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <span className="min-w-0 flex-1 whitespace-pre-line">
            {translate("The server did not accept")} {refused.split("\n").length === 1 ? translate("a saved change") : translate("some saved changes")}:{"\n"}
            {refused}
          </span>
          <Button type="button" variant="outline" className="h-9" onClick={() => outbox.clearRefused()}>
            {translate("Dismiss")}
          </Button>
        </div>
      )}

      {pendingOrders.length > 0 && (
        <section aria-label={translate("Incoming orders")} className="flex flex-col gap-2">
          <h2 className="text-sm font-semibold text-foreground">{translate("Incoming - needs a decision")} <span className="ml-1 rounded-full bg-destructive px-2 py-0.5 text-xs text-destructive-foreground">{pendingOrders.length}</span>
          </h2>
          <div className="flex gap-3 overflow-x-auto pb-2">
            {pendingOrders.map((order) => (
              <IncomingOrderCard key={order.id} order={order} branchId={branchId} />
            ))}
          </div>
        </section>
      )}
      {canAnswer && incoming.isError && (
        <p role="alert" className="text-xs text-destructive">
          {translate("Could not check for incoming orders. They will show here once the connection is back.")}
        </p>
      )}

      <PerformanceWidget branchId={branchId} />

      {tickets.isError && !tickets.data ? (
        <QueryError
          error={tickets.error}
          what={translate("the kitchen tickets")}
          onRetry={() => void tickets.refetch()}
          retrying={tickets.isFetching}
        />
      ) : (
        <div
          className={cn(
            "flex min-h-0 flex-1 snap-x snap-mandatory gap-3 overflow-x-auto sm:grid sm:snap-none sm:grid-cols-2 sm:gap-4 sm:overflow-hidden",
            columns.length > 4 ? "xl:grid-cols-5" : "xl:grid-cols-4",
          )}
        >
          {columns.map((col) => (
            <div key={col.status} className="flex w-[85%] shrink-0 snap-center flex-col gap-3 overflow-hidden rounded-2xl bg-secondary/40 p-3 sm:w-auto sm:shrink">
              <div className="flex items-center justify-between px-1">
                <h2 className="text-sm font-semibold text-foreground">{translate(col.label)}</h2>
                <span className="text-xs font-medium text-muted-foreground">
                  {byStatus(col.status).length}
                </span>
              </div>
              <div className="flex flex-1 flex-col gap-3 overflow-y-auto pb-2">
                {(tickets.isLoading || !canFetch) &&
                  Array.from({ length: 2 }).map((_, i) => (
                    <Skeleton key={i} className="h-32 rounded-2xl" />
                  ))}
                {byStatus(col.status).map((ticket) => (
                  <TicketCard key={ticket.id} ticket={ticket} branchId={branchId} />
                ))}
                {canFetch && !tickets.isLoading && byStatus(col.status).length === 0 && (
                  <p className="py-6 text-center text-xs text-muted-foreground">{translate("No tickets")}</p>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
