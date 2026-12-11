import { cookies, headers } from "next/headers";

export default async function RequestPage() {
  const agent = (await headers()).get("user-agent") ?? "";
  await new Promise((resolve) => setTimeout(resolve, 5));
  const visits = (await cookies()).get("visits")?.value ?? "none";
  return (
    <main>
      <p id="agent">{agent.length > 0 ? "agent seen" : "no agent"}</p>
      <p id="visits">visits:{visits}</p>
    </main>
  );
}
