import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getMessages } from "#src/i18n/server.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).admin.pages.home.title };
}

export default function AdminHomePage() {
  redirect("/admin/operations");
}
