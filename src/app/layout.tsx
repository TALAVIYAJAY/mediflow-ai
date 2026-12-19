import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MediFlow AI — Real-Time Voice Receptionist",
  description:
    "Full-stack Voice AI clinic receptionist built with Gemini Live API, FastAPI, Next.js, and Neon Postgres on Vercel.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="bg-slate-950 text-slate-100 antialiased font-sans">
        {children}
      </body>
    </html>
  );
}
