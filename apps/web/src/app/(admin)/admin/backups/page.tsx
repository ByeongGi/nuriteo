import { redirect } from "next/navigation";

export default function LegacyBackupsPage() {
  redirect("/admin/operations/backups");
}
