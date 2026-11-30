import Link from "next/link";
import type { ReactNode } from "react";
import { BotaoSairPlataforma } from "@/components/plataforma/BotaoSairPlataforma";
import { exigirPlataforma } from "@/lib/plataforma/servidor";

export const dynamic = "force-dynamic";

/**
 * Casca do painel da plataforma: cabeçalho simples da SYSGC. A autorização é do servidor e é repetida em CADA página
 * (um layout não é reavaliado na navegação entre páginas irmãs, então ele sozinho não protege nada).
 */
export default async function PainelPlataformaLayout({ children }: { children: ReactNode }) {
  const sessao = await exigirPlataforma();
  return (
    <div className="min-h-screen bg-slate-50">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-4">
          <Link href="/plataforma" className="text-lg font-extrabold tracking-tight text-slate-900">
            SYSGC <span className="font-medium text-slate-500 text-sm">Plataforma</span>
          </Link>
          <nav className="flex items-center gap-4 text-sm">
            <span className="hidden sm:inline text-slate-500">{sessao.administrador.nome}</span>
            <Link href="/plataforma/senha" className="font-semibold text-slate-600 hover:text-slate-900">
              Alterar senha
            </Link>
            <BotaoSairPlataforma />
          </nav>
        </div>
      </header>
      {children}
    </div>
  );
}
