import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ToastProvider } from "@/components/ui/ToastProvider";

export const dynamic = "force-dynamic";

/**
 * Metadados PRÓPRIOS da plataforma: sem manifesto de PWA (a administração não é um app instalável da loja), sem ícones
 * nem textos do Portal do Cliente, e fora de buscadores.
 */
export const metadata: Metadata = {
  title: "SYSGC — Plataforma",
  description: "Administração da plataforma SYSGC.",
  robots: { index: false, follow: false },
  manifest: null,
  appleWebApp: { capable: false, title: "SYSGC" },
  icons: { icon: [], shortcut: [], apple: [] },
};

/**
 * Layout RAIZ da área da plataforma. Independente do layout operacional: nada de AppShell, Sidebar, PDV, sincronização
 * offline nem dados de nenhuma conveniência. (O app/layout.tsx global reconhece /plataforma e entrega só o <html>/<body>.)
 */
export default function PlataformaLayout({ children }: { children: ReactNode }) {
  return <ToastProvider>{children}</ToastProvider>;
}
