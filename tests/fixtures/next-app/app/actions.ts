"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";

export async function greet(name: string): Promise<string> {
  return `hello, ${name}, from the server`;
}

export async function remember(form: FormData): Promise<void> {
  (await cookies()).set("visits", String(form.get("visits") ?? "1"), { path: "/" });
  redirect("/request");
}
