import { redirect } from "next/navigation";

export default function LegacyNotificationsPage() {
  redirect("/admin/operations/email-deliveries");
}
