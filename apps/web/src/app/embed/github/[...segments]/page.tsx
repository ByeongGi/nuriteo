import { getMessages } from "#src/i18n/server.ts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { EmbedGithubCard } from "@/app/embed/_components/embed-github-card.tsx";
import { embedPolicy } from "#src/embed/embed-policy.ts";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).embed.pages.githubTitle };
}

const REPOSITORY_SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/u;
const MAX_SEGMENTS = 64;

interface Props {
  readonly params: Promise<{ readonly segments: string[] }>;
}

/** `/embed/github/<owner>/<repo>[/tree/<ref>/<path>]`, the same shape as GitHub's own URLs and /github/. */
export default async function EmbedGithubPage({ params }: Props) {
  const { segments } = await params;
  const decoded = segments.map((segment) => safeDecode(segment));
  const [owner, repo] = decoded;
  if (
    owner === undefined ||
    repo === undefined ||
    decoded.length > MAX_SEGMENTS ||
    !REPOSITORY_SEGMENT.test(owner) ||
    !REPOSITORY_SEGMENT.test(repo) ||
    owner.startsWith(".") ||
    repo.startsWith(".") ||
    decoded.some((segment) => segment === undefined || segment === "" || segment === "." || segment === "..") ||
    (decoded.length > 2 && (decoded[2] !== "tree" || decoded.length < 4))
  )
    notFound();
  const openHref = `/github/${segments.join("/")}`;
  return (
    <EmbedGithubCard
      allowlist={embedPolicy("public").allowlist}
      openHref={openHref}
      repository={`${owner}/${repo.replace(/\.git$/u, "")}`}
    />
  );
}

function safeDecode(segment: string): string | undefined {
  try {
    const value = decodeURIComponent(segment);
    return /[/\\\u0000-\u001f\u007f]/u.test(value) ? undefined : value;
  } catch {
    return undefined;
  }
}
