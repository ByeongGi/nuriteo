"use client";

import Link from "next/link";

import { useActivationForm } from "@/app/(public)/activate/_hooks/use-activation-form.ts";
import { ProductEntryShell } from "@/app/_components/product-entry-shell.tsx";
import { SystemStateMessage } from "@/app/_components/system-state-message.tsx";
import { SystemState } from "@/app/_components/system-state.tsx";
import { buttonVariants } from "@/components/ui/button.styles.ts";
import { Button } from "@/components/ui/button.tsx";
import { TextField } from "@/components/ui/field.tsx";

interface ActivationFormProps {
  readonly activationToken?: string | null | undefined;
}

export function ActivationForm({ activationToken }: ActivationFormProps) {
  const { error, handleSubmit, isPending, token } = useActivationForm(activationToken);

  if (token === null || token.trim().length === 0) {
    return (
      <SystemState
        actions={<Link className={buttonVariants({ className: "no-underline", variant: "primary" })} href="/sign-in">로그인으로 가기</Link>}
        alert
        description="초대 링크가 완전하지 않습니다. 초대 메일의 링크를 다시 열어 보세요. 그래도 안 되면 관리자에게 새 초대를 요청하세요."
        title="계정을 활성화할 수 없습니다"
      />
    );
  }

  return (
    <ProductEntryShell
      description="초대를 받으셨네요. 사용할 이름과 비밀번호를 정하면 바로 로그인할 수 있습니다."
      footer={<>이미 계정이 있나요? <Link className="inline-flex min-h-10 items-center font-medium text-foreground underline-offset-4 hover:underline" href="/sign-in">로그인</Link></>}
      title="계정을 활성화하세요"
      titleId="activation-title"
    >
      <form className="grid gap-4" onSubmit={handleSubmit} aria-busy={isPending}>
        <TextField label="이메일" description="초대 메일을 받은 주소를 입력하세요." name="email" type="email" autoComplete="username" required maxLength={320} disabled={isPending} />
        <TextField label="표시 이름" description="동료에게 보이는 이름입니다." name="displayName" autoComplete="name" required maxLength={200} disabled={isPending} />
        <TextField label="비밀번호" name="password" type="password" autoComplete="new-password" required disabled={isPending} />
        {error ? <SystemStateMessage tone="danger">{error}</SystemStateMessage> : null}
        <Button type="submit" size="lg" variant="primary" disabled={isPending}>{isPending ? "활성화 중…" : "계정 활성화"}</Button>
      </form>
    </ProductEntryShell>
  );
}
