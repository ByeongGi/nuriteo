import { cookies, headers } from "next/headers";

import { remember } from "../actions";

export default async function RequestPage() {
  const agent = (await headers()).get("user-agent") ?? "";
  await new Promise((resolve) => setTimeout(resolve, 5));
  const visits = (await cookies()).get("visits")?.value ?? "none";
  return (
    <main>
      <p id="agent">{agent.length > 0 ? "agent seen" : "no agent"}</p>
      <p id="visits">visits:{visits}</p>
      <form action={remember}>
        <input id="visits-input" name="visits" defaultValue="1" />
        <button id="remember" type="submit">
          remember
        </button>
      </form>
    </main>
  );
}
