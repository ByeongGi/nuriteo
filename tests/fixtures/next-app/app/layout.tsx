import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Next on the virtual kernel",
  description: "A minimal App Router project"
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
