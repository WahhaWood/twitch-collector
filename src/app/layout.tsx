import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Twitch Collector",
  description: "Прогресс дропсов и значков Twitch",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="ru" className="h-full antialiased">
      <body className="flex min-h-full flex-col bg-bg text-fg">{children}</body>
    </html>
  );
}
