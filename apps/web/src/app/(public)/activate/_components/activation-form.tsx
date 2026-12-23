"use client";

import Link from "next/link";

import { useActivationForm } from "@/app/(public)/activate/_hooks/use-activation-form.ts";
import { ProductEntryShell } from "@/app/_components/product-entry-shell.tsx";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { SystemState } from "@/app/_components/system-state.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

interface ActivationFormProps {
  readonly activationToken?: string | null | undefined;
}

export function ActivationForm({ activationToken }: ActivationFormProps) {
  const t = useMessages();
  const { error, handleSubmit, isPending, token } = useActivationForm(activationToken);

  if (token === null || token.trim().length === 0) {
    return (
      <SystemState
        actions={
          <Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href="/sign-in">
            {t.errors.goToSignIn}
          </Link>
        }
        alert
        description={t.publicPages.activate.invalidLinkDescription}
        title={t.publicPages.activate.invalidLinkTitle}
      />
    );
  }

  return (
    <ProductEntryShell
      description={t.publicPages.activate.description}
      footer={
        <>
          {t.publicPages.activate.haveAccount}{" "}
          <Link
            className="inline-flex min-h-10 items-center font-medium text-foreground underline-offset-4 hover:underline"
            href="/sign-in"
          >
            {t.publicPages.activate.signIn}
          </Link>
        </>
      }
      title={t.publicPages.activate.title}
      titleId="activation-title"
    >
      <form className="grid gap-4" onSubmit={handleSubmit} aria-busy={isPending}>
        <TextField
          label={t.publicPages.activate.email}
          description={t.publicPages.activate.emailDescription}
          name="email"
          type="email"
          autoComplete="username"
          required
          maxLength={320}
          disabled={isPending}
        />
        <TextField
          label={t.publicPages.activate.displayName}
          description={t.publicPages.activate.displayNameDescription}
          name="displayName"
          autoComplete="name"
          required
          maxLength={200}
          disabled={isPending}
        />
        <TextField
          label={t.publicPages.activate.password}
          name="password"
          type="password"
          autoComplete="new-password"
          required
          disabled={isPending}
        />
        {error ? <SystemStateMessage tone="danger">{error}</SystemStateMessage> : null}
        <Button type="submit" size="lg" variant="primary" disabled={isPending}>
          {isPending ? t.publicPages.activate.activating : t.publicPages.activate.submit}
        </Button>
      </form>
    </ProductEntryShell>
  );
}
