import type { Metadata } from "next";
import type { ReactNode } from "react";

import { NavLink } from "./_components/nav-link";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "주문 관리", template: "%s · 주문 관리" },
  description: "Next.js App Router 예제: 주문 관리 대시보드"
};

export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="ko">
      <body>
        <header className="topbar">
          <strong>주문 관리</strong>
          <nav aria-label="주요 화면">
            <NavLink href="/">대시보드</NavLink>
            <NavLink href="/orders">주문</NavLink>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
