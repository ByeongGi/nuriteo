"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";

import { activateInvitedAccount } from "@/services/activation/api.ts";
import { createActivationSchema } from "@/app/(public)/activate/_schema/activation.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import { collaborationError } from "@/lib/api/browser-security.ts";
import { createBrowserApiClient } from "@/lib/api/browser-client.ts";
import { useExclusiveMutation } from "@/lib/use-exclusive-mutation.ts";

import type { FormEvent } from "react";

export function useActivationForm(activationToken: string | null | undefined) {
  const t = useMessages();
  const router = useRouter();
  const searchParams = useSearchParams();
  const mutation = useExclusiveMutation();
  const [error, setError] = useState<string>();
  const token = activationToken === undefined ? searchParams.get("token") : activationToken;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    if (token === null) {
      setError(t.publicPages.activate.tokenMissing);
      return;
    }
    const parsed = createActivationSchema(t).safeParse({
      token,
      email: String(data.get("email") ?? ""),
      displayName: String(data.get("displayName") ?? ""),
      password: String(data.get("password") ?? "")
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? t.publicPages.activate.checkInput);
      return;
    }
    await mutation.run(async () => {
      setError(undefined);
      try {
        await activateInvitedAccount(createBrowserApiClient(), parsed.data);
        form.reset();
        router.replace("/sign-in?activated=1");
      } catch (cause) {
        setError(collaborationError(cause, "activation-invitation-terminal", t));
      }
    });
  }

  return {
    error,
    handleSubmit,
    isPending: mutation.isPending,
    token
  };
}
