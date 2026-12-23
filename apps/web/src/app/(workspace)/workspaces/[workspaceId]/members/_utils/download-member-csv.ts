import type { OrganizationMember } from "@nuriteo/api-client";

export function downloadMemberCsv(members: readonly OrganizationMember[]): void {
  const url = URL.createObjectURL(new Blob([`\uFEFF${createMemberCsv(members)}`], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `workspace-members-${new Date().toISOString().slice(0, 10)}.csv`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function createMemberCsv(members: readonly OrganizationMember[]): string {
  const rows = [
    ["display_name", "role", "user_id"],
    ...members.map((member) => [member.displayName, member.role, member.userId])
  ];
  return rows.map((row) => row.map(csvCell).join(",")).join("\n");
}

function csvCell(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
