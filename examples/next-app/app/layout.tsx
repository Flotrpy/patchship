import { PatchShip } from "@patchship/next/root";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ThemeProvider } from "../components/ThemeProvider";
import "./globals.css";

export const metadata: Metadata = { title: "PatchShip Next.js example" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body className="mx-auto max-w-2xl p-8 font-sans">
        <PatchShip>
          <ThemeProvider>{children}</ThemeProvider>
        </PatchShip>
      </body>
    </html>
  );
}
