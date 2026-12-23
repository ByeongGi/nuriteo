import { redirect } from "next/navigation";

export default function LegacyRegistriesPage() {
  redirect("/admin/integrations/registries");
}
