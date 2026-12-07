"use client";

import { AppNavigation } from "#src/app/_components/app-navigation.tsx";
import type { AppNavigationSection } from "#src/app/_components/app-navigation.tsx";

const sections: readonly AppNavigationSection[] = [
  {
    items: [
      { href: "/workspaces", icon: "home", label: "워크스페이스", matches: ["/workspaces", "/organizations"] },
      { href: "/account/security", icon: "account", label: "계정 설정", matches: ["/account"] }
    ]
  }
];

export function AuthenticatedNavigation() {
  return <AppNavigation label="주 메뉴" sections={sections} />;
}
