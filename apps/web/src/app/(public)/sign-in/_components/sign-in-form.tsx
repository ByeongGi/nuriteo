"use client";

import type { OidcLoginProvider } from "@nuriteo/api-client";
import Link from "next/link";

import { useSignInForm } from "@/app/(public)/sign-in/_hooks/use-sign-in-form.ts";
import { signInStyles } from "@/app/(public)/sign-in/_components/sign-in.styles.ts";
import { signInHref } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { ProductEntryShell } from "@/app/_components/product-entry-shell.tsx";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";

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
  const { destination, error, handleSubmit, isPending, passwordInput } = useSignInForm(returnTo);

  return (
    <ProductEntryShell
      title={reauthentication ? "다시 로그인해 주세요" : "로그인"}
      titleId="sign-in-title"
      description={reauthentication
        ? "중요한 작업을 하기 전에 본인인지 한 번 더 확인합니다. 로그인하면 보던 화면으로 돌아갑니다."
        : undefined}
      footer={reauthentication
        ? <Link className={styles.footerLink()} href={destination}>로그인하지 않고 돌아가기</Link>
        : <p className="m-0" id="sign-in-help">계정이 없거나 비밀번호를 잊었다면 관리자에게 문의하세요.</p>}
    >
      {activated ? <SystemStateMessage tone="success">계정을 만들었습니다. 방금 정한 비밀번호로 로그인하세요.</SystemStateMessage> : null}
      {oidcFailed ? <SystemStateMessage tone="danger">회사 계정으로 로그인하지 못했습니다. 다시 시도하거나 이메일과 비밀번호로 로그인하세요.</SystemStateMessage> : null}
      {providersLoadFailed ? (
        <SystemStateMessage tone="warning">
          <p>회사 계정 로그인 버튼을 불러오지 못했습니다. 이메일과 비밀번호로는 로그인할 수 있습니다.</p>
          <a className="w-fit font-medium underline underline-offset-4" href={signInHref(destination)}>다시 불러오기</a>
        </SystemStateMessage>
      ) : null}

      {providers.length > 0 ? (
        <div className={styles.oidc()} role="group" aria-label="회사 계정으로 로그인">
          {providers.map((provider) => (
            <Button className={styles.oidcButton()} key={provider.id} render={<a href={`/api/v1/auth/oidc/${provider.id}/begin?returnTo=${encodeURIComponent(destination)}`} />}>
              {provider.displayName} 계정으로 계속
            </Button>
          ))}
          <div className={styles.divider()}>또는 이메일로 로그인</div>
        </div>
      ) : null}

      <form className={styles.form()} method="post" onSubmit={handleSubmit} aria-busy={isPending}>
        <div className={styles.field()}>
          <label className={styles.label()} htmlFor="email">이메일</label>
          <Input
            id="email"
            name="email"
            type="email"
            size="lg"
            autoComplete="username"
            inputMode="email"
            maxLength={320}
            required
            disabled={isPending}
          />
        </div>

        <div className={styles.field()}>
          <label className={styles.label()} htmlFor="password">비밀번호</label>
          <Input
            ref={passwordInput}
            id="password"
            name="password"
            type="password"
            size="lg"
            autoComplete="current-password"
            required
            disabled={isPending}
            aria-describedby={error ? "sign-in-error" : undefined}
            aria-invalid={error ? true : undefined}
          />
        </div>

        {error ? (
          <SystemStateMessage id="sign-in-error" tone="danger">
            <p>{error.message}</p>
            {error.reference !== undefined && <p className={styles.reference()}>오류 번호 <code>{error.reference}</code></p>}
          </SystemStateMessage>
        ) : null}

        <Button className={styles.submit()} type="submit" size="lg" variant="primary" disabled={isPending}>
          {isPending ? "로그인 중…" : "로그인"}
        </Button>
      </form>
    </ProductEntryShell>
  );
}
