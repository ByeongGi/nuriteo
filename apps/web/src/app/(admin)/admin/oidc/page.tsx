import { redirect } from "next/navigation";

export default function LegacyOidcPage() {
  redirect("/admin/authentication/oidc");
}
