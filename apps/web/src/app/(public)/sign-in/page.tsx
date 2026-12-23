import { listOidcLoginProviders } from "@/services/oidc/api.ts";
import { getCurrentUser } from "@/services/session/api.ts";

import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { EntryUnavailable } from "#src/app/_components/entry-unavailable.tsx";
import { SignInForm } from "@/app/(public)/sign-in/_components/sign-in-form.tsx";
import { safeReturnTo } from "@/app/(public)/sign-in/_utils/return-to.ts";
import { getMessages } from "#src/i18n/server.ts";
import { createServerApiClient } from "#src/lib/api/server-client.ts";
import { isExplicitlySignedOut, safeRequestReference } from "#src/lib/api/presentation-error.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).signIn.metadataTitle };
}

interface SignInSearchParams {
  readonly activated?: string;
  readonly oidc?: string;
  readonly reauthenticate?: string;
  readonly returnTo?: string;
}

export default async function SignInPage({ searchParams }: { readonly searchParams: Promise<SignInSearchParams> }) {
  const query = await searchParams;
  const activated = query.activated === "1";
  const oidcFailed = query.oidc === "failed";
  const reauthentication = query.reauthenticate === "1";
  const returnTo = safeReturnTo(query.returnTo);
  try {
    const client = await createServerApiClient();
    await getCurrentUser(client);
  } catch (error) {
    if (isExplicitlySignedOut(error)) {
      try {
        const providers = await listOidcLoginProviders(await createServerApiClient());
        return (
          <SignInForm
            activated={activated}
            providers={providers.data}
            oidcFailed={oidcFailed}
            reauthentication={reauthentication}
            returnTo={returnTo}
          />
        );
      } catch {
        return (
          <SignInForm
            activated={activated}
            providers={[]}
            providersLoadFailed
            oidcFailed={oidcFailed}
            reauthentication={reauthentication}
            returnTo={returnTo}
          />
        );
      }
    }

    const t = await getMessages();
    return (
      <EntryUnavailable
        description={t.signIn.unavailableDescription}
        reference={safeRequestReference(error)}
        retryHref="/sign-in"
        title={t.signIn.unavailableTitle}
      />
    );
  }

  if (reauthentication) {
    try {
      const providers = await listOidcLoginProviders(await createServerApiClient());
      return <SignInForm providers={providers.data} oidcFailed={oidcFailed} reauthentication returnTo={returnTo} />;
    } catch {
      return (
        <SignInForm providers={[]} providersLoadFailed oidcFailed={oidcFailed} reauthentication returnTo={returnTo} />
      );
    }
  }

  redirect(returnTo);
}
