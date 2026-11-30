import type { ReactNode } from "react";

/** Moldura da tela de login da plataforma SYSGC. Sem logo nem textos de nenhuma conveniência. */
export function MoldePlataforma({ titulo, subtitulo, children }: { titulo: string; subtitulo?: string; children: ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-gradient-to-b from-slate-100 to-slate-50 px-4 py-10">
      <div className="w-full max-w-sm flex flex-col gap-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <span className="text-3xl font-extrabold tracking-tight text-slate-900">SYSGC</span>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-slate-900">{titulo}</h1>
            {subtitulo && <p className="text-slate-500 text-sm mt-1">{subtitulo}</p>}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white shadow-elevated p-6">{children}</div>
      </div>
    </main>
  );
}
