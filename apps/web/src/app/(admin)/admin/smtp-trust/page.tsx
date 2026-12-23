import { redirect } from "next/navigation";

export default function LegacySmtpTrustPage() {
  redirect("/admin/integrations/smtp/trust");
}
