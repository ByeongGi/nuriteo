import { redirect } from "next/navigation";

export default function LegacyUpdatesPage() {
  redirect("/admin/system/updates");
}
