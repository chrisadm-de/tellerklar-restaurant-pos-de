"use client";

import { registerSchema, type RegisterDto } from "@tellerklar-restaurant/types";
import { useSetupStatus } from "@/hooks/use-setup-status";
import { useQueryClient } from "@tanstack/react-query";
import { motion, useReducedMotion } from "motion/react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useForm } from "react-hook-form";
import { StatusNote, useNoteToast } from "@/components/ui/status-note";
import { Logo } from "@/components/layout/logo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PasswordInput } from "@/components/ui/password-input";
import { Label } from "@/components/ui/label";
import { useRegister } from "@/hooks/use-auth";
import { useI18n } from "@/lib/i18n/context";
import { signupErrorKey } from "@/lib/signup-error";
import { formResolver } from "@/lib/form-validation";
import { LOCALE_TAGS } from "@/lib/i18n/locales";

// The browser and the server can ship different ICU currency names and time zone lists.
const RegionalFields = dynamic(() => import("./regional-fields").then(module => module.RegionalFields), { ssr: false });

export default function SignupPage() {
  const { locale, t } = useI18n();
  const status = useSetupStatus();
  // Fail closed: an unreachable backend is never permission to show the form.
  if (status.isLoading) return <main lang={LOCALE_TAGS[locale]} className="flex flex-1 items-center justify-center" aria-busy="true" />;
  if (status.isError || !status.data) {
    return (
      <SignupNotice title={t("signup.closedTitle")} body={t("signup.statusError")}>
        <Button type="button" className="h-11" onClick={() => void status.refetch()}>{t("signup.retry")}</Button>
      </SignupNotice>
    );
  }
  if (!status.data.signupOpen) {
    return (
      <SignupNotice title={t("signup.closedTitle")} body={t("signup.closedBody")}>
        <Link href="/login" className="inline-flex h-11 items-center justify-center rounded-lg bg-primary px-6 text-sm font-medium text-primary-foreground">{t("signup.signIn")}</Link>
      </SignupNotice>
    );
  }
  return <SignupForm setupTokenRequired={status.data.setupTokenRequired} />;
}

function SignupNotice({ title, body, children }: { title: string; body: string; children: React.ReactNode }) {
  const { locale } = useI18n();
  return (
    <main lang={LOCALE_TAGS[locale]} className="flex flex-1 items-center justify-center bg-background px-4 py-10">
      <div className="flex w-full max-w-md flex-col items-center gap-4 text-center">
        <Link href="/"><Logo size={44} /></Link>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{title}</h1>
        <p role="status" className="text-sm text-muted-foreground">{body}</p>
        {children}
      </div>
    </main>
  );
}

function SignupForm({ setupTokenRequired }: { setupTokenRequired: boolean }) {
  const { locale, t } = useI18n();
  const router = useRouter();
  const queryClient = useQueryClient();
  const register = useRegister();
  const { note, clear, toast } = useNoteToast();
  const prefersReducedMotion = useReducedMotion();
  const defaultBranch = t("signup.mainBranch");
  const form = useForm<RegisterDto>({
    resolver: formResolver(registerSchema),
    defaultValues: { branchName: defaultBranch, regionalSettings: { country: "", currency: "", timezone: "", taxRegime: "CUSTOM" } },
  });
  const {
    register: field,
    handleSubmit,
    resetField,
    formState: { dirtyFields, errors },
  } = form;

  useEffect(() => {
    if (!dirtyFields.branchName) resetField("branchName", { defaultValue: defaultBranch });
  }, [defaultBranch, dirtyFields.branchName, resetField]);

  const onSubmit = (dto: RegisterDto) => {
    register.mutate(dto, {
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: ["auth", "setup-status"] });
        router.push("/dashboard");
      },
      onError: (err) => {
        toast.error(signupErrorKey(err));
      },
    });
  };

  return (
    <main lang={LOCALE_TAGS[locale]} className="relative flex flex-1 items-center justify-center overflow-hidden bg-background px-4 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[420px] bg-[radial-gradient(50%_50%_at_50%_0%,color-mix(in_oklch,var(--primary),transparent_90%),transparent)]"
      />
      <motion.div
        initial={prefersReducedMotion ? false : { opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
        className="w-full max-w-lg"
      >
        <div className="mb-6 flex flex-col items-center gap-2 text-center">
          <Link href="/">
            <Logo size={44} />
          </Link>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            TellerKlar
          </h1>
          <p className="text-sm text-muted-foreground">{t("signup.title")}</p>
        </div>

        <form noValidate onSubmit={handleSubmit(onSubmit)} className="flex flex-col gap-5">
          <div className="flex flex-col gap-2">
            <Label htmlFor="restaurantName">{t("signup.restaurant")}</Label>
            <Input
              id="restaurantName"
              autoComplete="organization"
              aria-invalid={!!errors.restaurantName}
              aria-describedby={errors.restaurantName ? "restaurant-error" : undefined}
              {...field("restaurantName")}
            />
            {errors.restaurantName && (
              <p id="restaurant-error" className="text-xs text-destructive">{t("signup.restaurantRequired")}</p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="branchName">{t("signup.branch")}</Label>
            <Input
              id="branchName"
              placeholder={defaultBranch}
              aria-invalid={!!errors.branchName}
              aria-describedby={errors.branchName ? "branch-error" : undefined}
              {...field("branchName")}
            />
            {errors.branchName && (
              <p id="branch-error" className="text-xs text-destructive">{t("signup.branchRequired")}</p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="ownerName">{t("signup.owner")}</Label>
            <Input
              id="ownerName"
              autoComplete="name"
              aria-invalid={!!errors.ownerName}
              aria-describedby={errors.ownerName ? "owner-error" : undefined}
              {...field("ownerName")}
            />
            {errors.ownerName && (
              <p id="owner-error" className="text-xs text-destructive">{t("signup.ownerRequired")}</p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="email">{t("signup.email")}</Label>
            <Input
              id="email"
              type="email"
              autoComplete="email"
              placeholder={t("signup.emailHint")}
              aria-invalid={!!errors.email}
              aria-describedby={errors.email ? "email-error" : undefined}
              {...field("email")}
            />
            {errors.email && <p id="email-error" className="text-xs text-destructive">{t("signup.invalidEmail")}</p>}
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="password">{t("signup.password")}</Label>
            <PasswordInput
              id="password"
              autoComplete="new-password"
              placeholder={t("signup.passwordHint")}
              aria-invalid={!!errors.password}
              aria-describedby={errors.password ? "password-error" : undefined}
              {...field("password")}
            />
            {errors.password && (
              <p id="password-error" className="text-xs text-destructive">{t("signup.passwordHint")}</p>
            )}
          </div>

          {setupTokenRequired && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="setupToken">{t("signup.setupToken")}</Label>
              <PasswordInput id="setupToken" autoComplete="off" spellCheck={false} aria-describedby="setup-token-hint" {...field("setupToken")} />
              <p id="setup-token-hint" className="text-xs text-muted-foreground">{t("signup.setupTokenHint")}</p>
            </div>
          )}

          <RegionalFields form={form} />
          {errors.regionalSettings?.country && <p role="alert" className="text-xs text-destructive">{t("signup.chooseCountry")}</p>}

          <StatusNote note={note && { ...note, text: t(note.text) }} onClear={clear} />
          <Button type="submit" className="mt-2 h-11" disabled={register.isPending}>
            {register.isPending ? t("signup.creating") : t("signup.create")}
          </Button>
        </form>

        <p className="mt-8 text-center text-xs text-muted-foreground">
          {t("signup.haveAccount")}{" "}
          <Link href="/login" className="font-medium text-foreground hover:underline">
            {t("signup.signIn")}
          </Link>
        </p>
      </motion.div>
    </main>
  );
}
