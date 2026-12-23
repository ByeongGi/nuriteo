"use client";

import type { OidcLoginProvider } from "@nuriteo/api-client";
import Link from "next/link";

import { useSignInForm } from "@/app/(public)/sign-in/_hooks/use-sign-in-form.ts";
import { signInStyles } from "@/app/(public)/sign-in/_components/sign-in.styles.ts";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { ProductEntryShell } from "@/app/_components/product-entry-shell.tsx";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { LanguageSelector } from "@/components/language-selector.tsx";
import { TextField } from "@/components/ui/text-field.tsx";
import { formatMessage } from "@/i18n/format.ts";
import { useMessages } from "@/i18n/i18n-provider.tsx";

interface SignInFormProps {
  readonly activated?: boolean;
  readonly oidcFailed?: boolean;
  readonly providers?: readonly OidcLoginProvider[];
  readonly providersLoadFailed?: boolean;
  readonly reauthentication?: boolean;
  readonly returnTo?: string;
}

export function SignInForm({
  activated = false,
  oidcFailed = false,
  providers = [],
  providersLoadFailed = false,
  reauthentication = false,
  returnTo = "/workspaces"
}: SignInFormProps) {
  const styles = signInStyles();
  const t = useMessages();
  const { destination, error, handleSubmit, isPending, passwordInput } = useSignInForm(returnTo);

  return (
    <ProductEntryShell
      title={reauthentication ? t.signIn.reauthenticationTitle : t.signIn.title}
      titleId="sign-in-title"
      description={reauthentication ? t.signIn.reauthenticationDescription : undefined}
      footer={
        <>
          {reauthentication ? (
            <Link className={styles.footerLink()} href={destination}>
              {t.signIn.returnWithoutSignIn}
            </Link>
          ) : (
            <p className="m-0" id="sign-in-help">
              {t.signIn.help}
            </p>
          )}
          <LanguageSelector className="mt-4 justify-self-center" />
        </>
      }
    >
      {activated ? <SystemStateMessage tone="success">{t.signIn.activated}</SystemStateMessage> : null}
      {oidcFailed ? <SystemStateMessage tone="danger">{t.signIn.oidcFailed}</SystemStateMessage> : null}
      {providersLoadFailed ? (
        <SystemStateMessage tone="warning">
          <p>{t.signIn.providersLoadFailed}</p>
          <a className="w-fit font-medium underline underline-offset-4" href={signInHref(destination)}>
            {t.signIn.reloadProviders}
          </a>
        </SystemStateMessage>
      ) : null}

      {providers.length > 0 ? (
        <div className={styles.oidc()} role="group" aria-label={t.signIn.oidcGroup}>
          {providers.map((provider) => (
            <Button
              className={styles.oidcButton()}
              key={provider.id}
              render={<a href={`/api/v1/auth/oidc/${provider.id}/begin?returnTo=${encodeURIComponent(destination)}`} />}
            >
              {formatMessage(t.signIn.continueWith, { provider: provider.displayName })}
            </Button>
          ))}
          <div className={styles.divider()}>{t.signIn.orEmail}</div>
        </div>
      ) : null}

      <form className={styles.form()} method="post" onSubmit={handleSubmit} aria-busy={isPending}>
        <TextField
          autoComplete="username"
          controlClassName={styles.control()}
          disabled={isPending}
          id="email"
          inputMode="email"
          label={t.signIn.email}
          maxLength={320}
          name="email"
          required
          type="email"
        />
        <TextField
          ref={passwordInput}
          aria-describedby={error ? "sign-in-error" : undefined}
          aria-invalid={error ? true : undefined}
          autoComplete="current-password"
          controlClassName={styles.control()}
          disabled={isPending}
          id="password"
          label={t.signIn.password}
          name="password"
          required
          type="password"
        />

        {error ? (
          <SystemStateMessage id="sign-in-error" tone="danger">
            <p>{error.message}</p>
            {error.reference !== undefined && (
              <p className={styles.reference()}>
                {t.common.errorReference} <code>{error.reference}</code>
              </p>
            )}
          </SystemStateMessage>
        ) : null}

        <Button className={styles.submit()} type="submit" size="lg" variant="primary" disabled={isPending}>
          {isPending ? t.signIn.submitting : t.signIn.submit}
        </Button>
      </form>
    </ProductEntryShell>
  );
}
