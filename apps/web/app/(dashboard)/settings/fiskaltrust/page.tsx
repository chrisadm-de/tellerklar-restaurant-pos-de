"use client";

import { useI18n } from "@/lib/i18n/context";
import { CheckCircle2, CircleDashed, ShieldAlert, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { toast } from "@/lib/toast";
import { SettingsTabs } from "@/components/settings/settings-tabs";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { useBranch } from "@/hooks/use-branch";
import { useSettings } from "@/hooks/use-settings";
import {
  useFiskaltrustActions,
  useFiskaltrustSettings,
  useFiskaltrustStats,
  type FiskaltrustSettings,
  type FtProblemCode,
} from "@/hooks/use-fiskaltrust";
import { ApiError } from "@/lib/api";

const errMsg = (e: unknown, fallback: string) => (e instanceof ApiError ? e.message : fallback);

// Problem codes arrive as stable identifiers so the wording lives in i18n,
// not in a German-only server string.
const PROBLEM_TEXT: Record<FtProblemCode, string> = {
  COUNTRY_NOT_DE: "This branch is not in Germany. Set its country to Germany (DE) under General.",
  URL_INVALID: "The URL must start with http:// or https://.",
  CASHBOX_MISSING: "Enter the CashBox ID from the fiskaltrust.Portal.",
  TOKEN_MISSING: "Enter the CashBox access token from the fiskaltrust.Portal.",
};

const SELECT =
  "h-11 w-full rounded-lg border border-input bg-background px-3 text-base text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function ConnectionForm({ branchId, s }: { branchId: string; s: FiskaltrustSettings }) {
  const { t } = useI18n();
  const { save, health } = useFiskaltrustActions(branchId);
  const [enabled, setEnabled] = useState(s.enabled);
  const [mode, setMode] = useState<"BYODC" | "CLOUD">(s.mode === "byodc" ? "BYODC" : "CLOUD");
  const [url, setUrl] = useState(s.url);
  const [cashboxId, setCashboxId] = useState(s.cashboxId);
  const [token, setToken] = useState("");
  const [sandbox, setSandbox] = useState(s.sandbox);
  const [posSystemId, setPosSystemId] = useState(s.posSystemId);
  const [terminalId, setTerminalId] = useState(s.terminalId);
  const [reachable, setReachable] = useState<boolean | null>(null);

  return (
    <Card className="flex max-w-3xl flex-col gap-5 p-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t("fiskaltrust (KassenSichV)")}</h2>
        <p className="text-sm text-muted-foreground">
          {t("Every paid sale at a German branch is signed by the TSE through fiskaltrust.Middleware. Enter the CashBox details from the fiskaltrust.Portal here; they are stored per branch and the access token is encrypted.")}
        </p>
      </div>

      <p className="text-xs text-muted-foreground">
        {s.source === "branch"
          ? t("These values come from this branch.")
          : t("No values saved for this branch yet — the server environment applies until you save.")}
      </p>

      {s.problems.length > 0 && (
        <ul className="list-disc rounded-xl border border-destructive/30 bg-destructive/5 p-4 pl-8 text-sm text-destructive">
          {s.problems.map((p) => (
            <li key={p}>{t(PROBLEM_TEXT[p])}</li>
          ))}
        </ul>
      )}

      <div className="flex items-center justify-between gap-4">
        <div>
          <Label htmlFor="ft-enabled">{t("Enable fiscalisation at this branch")}</Label>
          <p className="text-xs text-muted-foreground">{t("Once on, a paid sale cannot be completed without a fiscal record.")}</p>
        </div>
        <Switch id="ft-enabled" checked={enabled} onCheckedChange={setEnabled} />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ft-mode">{t("Connection type")}</Label>
          <select
            id="ft-mode"
            className={SELECT}
            value={mode}
            onChange={(e) => {
              const next = e.target.value as "BYODC" | "CLOUD";
              setMode(next);
              // Switching type suggests the matching default host; the operator
              // can still type any URL afterwards.
              if (next === "CLOUD") setUrl(s.defaults.url.includes("fiskaltrust.cloud") ? s.defaults.url : "https://pos-api-sandbox.fiskaltrust.cloud");
              else setUrl("http://fiskaltrust-middleware:80");
            }}
          >
            <option value="CLOUD">{t("Cloud (fiskaltrust PosSystem API)")}</option>
            <option value="BYODC">{t("BYODC (middleware in your network)")}</option>
          </select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ft-env">{t("Environment")}</Label>
          <select
            id="ft-env"
            className={SELECT}
            value={sandbox ? "sandbox" : "production"}
            onChange={(e) => setSandbox(e.target.value === "sandbox")}
          >
            <option value="sandbox">{t("Sandbox")}</option>
            <option value="production">{t("Production")}</option>
          </select>
          <p className="text-xs text-muted-foreground">{t("Sandbox receipts are never sent to a live TSE, and production receipts never to a sandbox.")}</p>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="ft-url">{t("Middleware URL")}</Label>
        <Input id="ft-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://pos-api-sandbox.fiskaltrust.cloud" />
        <p className="text-xs text-muted-foreground">
          {mode === "CLOUD"
            ? t("The PosSystem API base URL: pos-api-sandbox.fiskaltrust.cloud for the sandbox, pos-api.fiskaltrust.cloud for production.")
            : t("The address of your middleware, e.g. http://fiskaltrust-middleware:80 on the local network.")}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ft-cashbox">{t("CashBox ID")}</Label>
          <Input id="ft-cashbox" value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} placeholder="00000000-0000-0000-0000-000000000000" className="font-mono text-sm" />
          <p className="text-xs text-muted-foreground">{t("The GUID shown in the fiskaltrust.Portal under the CashBox details.")}</p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="ft-token">{t("Access token")}</Label>
          <Input
            id="ft-token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={s.hasAccessToken ? t("Stored — leave empty to keep it") : t("Paste the CashBox access token")}
          />
          <p className="text-xs text-muted-foreground">
            {s.hasAccessToken ? t("A token is stored for this branch, encrypted. Leave the field empty to keep it.") : t("No token stored yet.")}
          </p>
        </div>
      </div>

      <details className="rounded-xl border border-border p-4">
        <summary className="cursor-pointer text-sm font-medium text-foreground">{t("Advanced")}</summary>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ft-pos">{t("POS system ID")}</Label>
            <Input id="ft-pos" value={posSystemId} onChange={(e) => setPosSystemId(e.target.value)} className="font-mono text-sm" placeholder={s.defaults.posSystemId} />
            <p className="text-xs text-muted-foreground">{t("Leave empty to use the built-in POS system ID.")}</p>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="ft-terminal">{t("Terminal ID")}</Label>
            <Input id="ft-terminal" value={terminalId} onChange={(e) => setTerminalId(e.target.value)} className="font-mono text-sm" placeholder={s.defaults.terminalId} />
            <p className="text-xs text-muted-foreground">{t("Leave empty to use the default terminal name.")}</p>
          </div>
        </div>
      </details>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-sm" role="status">
          {reachable === null ? null : reachable ? (
            <>
              <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
              <span className="text-foreground">{t("Middleware reachable")}</span>
            </>
          ) : (
            <>
              <ShieldAlert className="h-4 w-4 text-destructive" aria-hidden />
              <span className="text-destructive">{t("Middleware not reachable")}</span>
            </>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={health.isPending}
            onClick={() =>
              health.mutate(undefined, {
                onSuccess: (r) => setReachable(r.reachable),
                onError: (e) => toast.error(errMsg(e, t("Something went wrong"))),
              })
            }
          >
            {t("Test connection")}
          </Button>
          <Button
            disabled={save.isPending}
            onClick={() =>
              save.mutate(
                { enabled, mode, url, cashboxId, accessToken: token || undefined, sandbox, posSystemId, terminalId },
                {
                  onSuccess: () => {
                    setToken("");
                    toast.success(t("Saved"));
                  },
                  onError: (e) => toast.error(errMsg(e, t("Something went wrong"))),
                },
              )
            }
          >
            {t("Save")}
          </Button>
        </div>
      </div>
    </Card>
  );
}

function ReceiptStats({ branchId }: { branchId: string }) {
  const { t } = useI18n();
  const { data, isLoading } = useFiskaltrustStats(branchId);

  return (
    <Card className="max-w-3xl p-6">
      <div className="mb-3 flex items-center gap-2">
        <ShieldCheck className="h-4 w-4 text-muted-foreground" aria-hidden />
        <h2 className="text-lg font-semibold text-foreground">{t("Receipts")}</h2>
      </div>
      {isLoading || !data ? (
        <Skeleton className="h-10" />
      ) : data.total === 0 ? (
        <p className="text-sm text-muted-foreground">{t("No receipts yet. They appear here as sales are paid.")}</p>
      ) : (
        <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
          <span className="inline-flex items-center gap-1.5"><CheckCircle2 className="h-4 w-4 text-success" aria-hidden />{t("Signed: {n}", { n: data.submitted })}</span>
          <span className="inline-flex items-center gap-1.5"><CircleDashed className="h-4 w-4 text-muted-foreground" aria-hidden />{t("Waiting: {n}", { n: data.pending })}</span>
          <span className="inline-flex items-center gap-1.5"><ShieldAlert className="h-4 w-4 text-destructive" aria-hidden />{t("Failed: {n}", { n: data.failed })}</span>
        </div>
      )}
    </Card>
  );
}

export default function FiskaltrustPage() {
  const { t } = useI18n();
  const { branchId } = useBranch();
  const { data, isLoading } = useFiskaltrustSettings(branchId);
  const country = useSettings(branchId).data?.branch.country;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <h1 className="text-[32px] font-semibold tracking-tight text-foreground">{t("Settings")}</h1>
        <p className="text-sm text-muted-foreground">{t("Restaurant, branch, and staff configuration")}</p>
      </div>
      <SettingsTabs />
      {country && country !== "DE" ? (
        <Card className="max-w-3xl p-6 text-sm">
          {t("KassenSichV applies only to branches in Germany. Set this branch’s country to Germany under General to use it.")}
        </Card>
      ) : isLoading || !data || !branchId ? (
        <Skeleton className="h-72 max-w-3xl rounded-xl" />
      ) : (
        <>
          <ConnectionForm key={`${branchId}|${data.source}|${data.enabled}|${data.url}|${data.hasAccessToken}`} branchId={branchId} s={data} />
          <ReceiptStats branchId={branchId} />
        </>
      )}
    </div>
  );
}
