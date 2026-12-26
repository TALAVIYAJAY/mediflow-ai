import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MediFlow AI — Voice AI, Hybrid RAG & Automation",
  description:
    "Production clinical Voice AI receptionist built with Gemini 4 Live API, FastAPI, Neon pgvector RAG, Multi-Agent LangGraph, MCP, and n8n Webhooks.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#070b14",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="bg-[#070b14] text-slate-100 antialiased font-sans selection:bg-indigo-500/30 selection:text-white">
        {children}
      </body>
    </html>
  );
}
