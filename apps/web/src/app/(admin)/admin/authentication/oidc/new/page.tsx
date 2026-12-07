import type { Metadata } from "next";

import { NewOidcProvider } from "@/app/(admin)/admin/authentication/oidc/_components/provider-console.tsx";

export const metadata: Metadata = { title: "로그인 제공자 추가" };

export default function NewOidcProviderPage() {
  return <NewOidcProvider />;
}
