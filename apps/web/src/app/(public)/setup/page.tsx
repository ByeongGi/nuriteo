import { getSetupStatus } from "@/services/setup/api.ts";

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { tv } from "tailwind-variants";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { ProductEntryShell } from "#src/app/_components/product-entry-shell.tsx";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { buttonVariants } from "#src/components/ui/button.styles.ts";
import { safeRequestReference } from "#src/lib/api/presentation-error.ts";

export const metadata: Metadata = {
  title: "처음 설정"
};

const COMPOSE_BOOTSTRAP_COMMAND = "docker compose run --rm bootstrap-admin";

const setupStyles = tv({
  slots: {
    steps: "m-0 grid list-none gap-5 p-0",
    step: "grid grid-cols-[1.75rem_minmax(0,1fr)] gap-3",
    number: "grid size-7 place-items-center rounded-full bg-selected text-sm font-semibold text-accent-foreground",
    copy: "grid min-w-0 gap-1.5 pt-0.5",
    title: "m-0 text-sm font-semibold",
    description: "m-0 text-sm leading-relaxed text-muted-foreground [word-break:keep-all]",
    command: "block select-all rounded-md bg-subtle p-3 font-mono text-sm [overflow-wrap:anywhere]"
  }
});

export default async function SetupPage() {
  const styles = setupStyles();
  let bootstrapRequired: boolean;

  try {
    const client = await createServerApiClient();
    const result = await getSetupStatus(client);
    bootstrapRequired = result.data.bootstrapRequired;
  } catch (error) {
    return (
      <EntryUnavailable
        description="API 서버가 응답하지 않습니다. 변경된 것은 없습니다. 서버가 실행 중인지 확인한 뒤 다시 시도하세요."
        reference={safeRequestReference(error)}
        retryHref="/setup"
        title="설정 상태를 확인할 수 없습니다"
      />
    );
  }

  if (!bootstrapRequired) {
    redirect("/sign-in");
  }

  return (
    <ProductEntryShell
      description="NURITEO를 처음 실행했습니다. 첫 관리자 계정은 보안을 위해 서버에서만 만들 수 있습니다."
      footer="관리자 비밀번호는 이 화면에 입력하거나 표시하지 않습니다."
      title="서버에서 첫 관리자를 만드세요"
      titleId="setup-title"
    >
      <ol className={styles.steps()}>
        <li className={styles.step()}>
          <span aria-hidden="true" className={styles.number()}>1</span>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>관리자 정보 준비</h2>
            <p className={styles.description()}>서버의 배포 설정에 관리자 이메일과 비밀번호 파일을 지정하세요.</p>
          </div>
        </li>
        <li className={styles.step()}>
          <span aria-hidden="true" className={styles.number()}>2</span>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>명령 실행</h2>
            <p className={styles.description()}>Docker Compose로 설치했다면 서버에서 실행하세요.</p>
            <code className={styles.command()}>{COMPOSE_BOOTSTRAP_COMMAND}</code>
          </div>
        </li>
        <li className={styles.step()}>
          <span aria-hidden="true" className={styles.number()}>3</span>
          <div className={styles.copy()}>
            <h2 className={styles.title()}>로그인</h2>
            <p className={styles.description()}>명령이 끝나면 아래 버튼을 눌러 로그인 화면으로 이동하세요.</p>
          </div>
        </li>
      </ol>
      <a className={buttonVariants({ className: "no-underline", size: "lg", variant: "primary" })} href="/">설정 완료 확인</a>
    </ProductEntryShell>
  );
}
