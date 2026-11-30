"use client";

import { useState } from "react";
import { LogOut } from "lucide-react";
import { logoutPlataformaAction } from "@/lib/plataforma/sessao-actions";

export function BotaoSairPlataforma() {
  const [saindo, setSaindo] = useState(false);

  async function sair() {
    if (saindo) return;
    setSaindo(true);
    try {
      await logoutPlataformaAction();
    } finally {
      window.location.assign("/plataforma/login");
    }
  }

  return (
    <button
      type="button"
      onClick={sair}
      disabled={saindo}
      className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-600 hover:text-slate-900 disabled:opacity-60"
    >
      <LogOut className="w-4 h-4" /> Sair
    </button>
  );
}
