"use client";

import { useStaffFormat } from "@/hooks/use-staff-format";
import { useI18n } from "@/lib/i18n/context";
import { useQueryClient } from "@tanstack/react-query";
import { QRCodeSVG } from "qrcode.react";
import { CheckCircle2, Copy, CreditCard, ExternalLink, FlaskConical, Globe } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  useActiveGateway,
  useCreateGatewayPayment,
  useRefreshGatewayPayment,
  useSimulateCard,
  type GatewayPaymentRow,
} from "@/hooks/use-payment-gateways";
import { ApiError } from "@/lib/api";
import { fromMinorUnits } from "@/lib/money-units";

declare global {
  interface Window {
    TellerKlarNative?: { openExternal?: (url: string) => void };
  }
}

/** In the Android app the page opens in the phone's browser; elsewhere in a new tab. */
function openPaymentPage(url: string) {
  const native = typeof window === "undefined" ? undefined : window.TellerKlarNative;
  if (native?.openExternal) native.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

// Offers the customer a provider-hosted payment page for the bill's balance.
// The amount is worked out by the server; this only asks for a link, shows it
// and re-checks its status. "Paid" here is whatever the server says after it
// has asked the provider itself, never what the customer's browser reports.
export function OnlinePayment({
  orderId,
  branchId,
  disabled,
  amount,
}: {
  orderId: string;
  branchId: string | null;
  disabled?: boolean;
  /** Split-pay share to charge; omitted means the whole remaining balance. */
  amount?: number;
}) {
  const fmt = useStaffFormat();
  const { t: translate } = useI18n();
  const { data: active } = useActiveGateway();
  const create = useCreateGatewayPayment(branchId ?? "");
  const refresh = useRefreshGatewayPayment(branchId ?? "");
  const simulate = useSimulateCard(branchId ?? "");
  const qc = useQueryClient();
  const [pay, setPay] = useState<GatewayPaymentRow | null>(null);
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const waiting = pay?.status === "CREATED";
  useEffect(() => {
    if (!waiting || !pay) return;
    const t = setInterval(() => {
      refresh.mutate(pay.id, {
        onSuccess: (r) => {
          setPay(r);
          if (r.status === "SUCCEEDED" && r.mode === "LIVE") void qc.invalidateQueries();
        },
      });
    }, 4000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, pay?.id]);

  if (!active || !branchId) return null;

  const start = () => {
    setError(null);
    create.mutate(
      { orderId, customerPhone: phone, amount },
      { onSuccess: setPay, onError: (e) => setError(e instanceof ApiError ? e.message : translate("Could not create the payment link")) },
    );
  };
  const tapCard = () => {
    if (!pay) return;
    setError(null);
    simulate.mutate(pay.id, {
      onSuccess: (r) => setPay(r),
      onError: (e) => setError(e instanceof ApiError ? e.message : translate("Could not simulate the card")),
    });
  };
  const chargedAmount = pay ? fmt.currency(fromMinorUnits(pay.amountMinor, pay.currency), pay.currency) : "";

  return (
    <section className="flex flex-col gap-2 rounded-xl border border-border bg-card p-4" aria-label={translate("Pay online with {name}", { name: active.name })}>
      <div className="flex items-center gap-2 text-sm font-medium text-foreground">
        <Globe className="h-4 w-4" aria-hidden /> {translate("Pay online with {name}", { name: active.name })}{active.mode === "TEST" && (
          <span className="inline-flex items-center gap-1 rounded bg-warning/10 px-1.5 py-0.5 text-xs text-warning">
            <FlaskConical className="h-3 w-3" aria-hidden /> {translate("Test mode")}
          </span>
        )}
      </div>

      {!pay || pay.status === "EXPIRED" || pay.status === "FAILED" ? (
        <>
          <p className="text-xs text-muted-foreground">{translate("Creates a {name} page for the amount still due on this bill, or sends it to the card terminal when Stripe Terminal is active. Card details never reach TellerKlar.", { name: active.name })}</p>
          <p className="text-xs text-warning">{amount !== undefined
            ? translate("This link charges the amount filled in above; leave the field empty for the full remaining balance.")
            : translate("This link charges the full remaining balance of the bill. Fill in an amount above to charge only that share.")}</p>
          {active.requiresCustomerPhone && (
            <div className="flex flex-col gap-1">
              <Label htmlFor="gw-phone" className="text-xs">{translate("Customer phone (required by {name})", { name: active.name })}</Label>
              <Input id="gw-phone" type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </div>
          )}
          <Button type="button" variant="outline" disabled={disabled || create.isPending || (active.requiresCustomerPhone && phone.length < 6)} onClick={start}>
            {create.isPending ? translate("Creating link…") : translate("Create payment link")}
          </Button>
          {pay?.status === "EXPIRED" && <p className="text-xs text-muted-foreground">{translate("The last link expired. Create a new one.")}</p>}
        </>
      ) : null}

      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}

      {/* A terminal payment has no checkout URL: the card is collected on the
          physical reader, so show a waiting card instead of a QR code. */}
      {pay?.status === "CREATED" && !pay.checkoutUrl && (
        <div className="flex flex-col items-center gap-2 rounded-lg border p-3">
          <CreditCard className="h-6 w-6 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">{translate("Present the card on the terminal")}</p>
          <p className="text-xs text-neutral-600" role="status" aria-live="polite">{translate("Waiting for the card payment on the reader. The bill closes only after {name} confirms the payment; this updates by itself.", { name: active.name })}</p>
          {active.mode === "TEST" && (
            <>
              <Button type="button" size="sm" variant="outline" disabled={simulate.isPending} onClick={tapCard}>
                <FlaskConical className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                {simulate.isPending ? translate("Simulating…") : translate("Simulate card tap")}
              </Button>
              <p className="text-center text-xs text-muted-foreground">{translate("Test mode only: makes the simulated reader tap a card, so you can run the whole flow without hardware.")}</p>
            </>
          )}
        </div>
      )}

      {pay?.status === "CREATED" && pay.checkoutUrl && (
        <div className="flex flex-col items-center gap-2 rounded-lg bg-white p-3">
          <QRCodeSVG value={pay.checkoutUrl} size={168} level="M" marginSize={1} />
          <p className="text-xs font-medium text-[#17251d]">{translate("Scan to pay {amount}", { amount: chargedAmount })}</p>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => openPaymentPage(pay.checkoutUrl!)}>
              <ExternalLink className="mr-1.5 h-3.5 w-3.5" aria-hidden /> {translate("Open")}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(pay.checkoutUrl!).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}>
              <Copy className="mr-1.5 h-3.5 w-3.5" aria-hidden /> {copied ? translate("Copied") : translate("Copy link")}
            </Button>
          </div>
          <p className="text-xs text-neutral-600" role="status" aria-live="polite">{translate("Waiting for the customer to pay. The bill closes only after {name} confirms the payment; this updates by itself.", { name: active.name })}</p>
        </div>
      )}

      {pay?.status === "SUCCEEDED" && (
        <p className="flex items-start gap-2 rounded-lg bg-success/10 px-3 py-2 text-sm text-success" role="status">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          {pay.mode === "TEST"
            ? translate("Test payment of {amount} worked. No real money moved and the bill is still unpaid.", { amount: chargedAmount })
            : translate("Paid {amount} online.", { amount: chargedAmount })}
        </p>
      )}
      {pay?.status === "NEEDS_REVIEW" && (
        <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
          {translate("A payment needs attention:")} {pay.note ?? translate("check the provider dashboard")}{translate(". It is listed under Settings → Payments.")}
        </p>
      )}
    </section>
  );
}
