import Link from "next/link";
import { AlertTriangle, ShieldAlert } from "lucide-react";
import type { EstadoGuarda } from "@/lib/licenca/guarda";

/**
 * Faixa de aviso no topo das telas (componente de servidor: o texto vem da política, avaliada no servidor).
 * Nível 1 = pagamento pendente · 2 = segundo aviso · 3 = suspenso. Sem aviso, não renderiza nada.
 */
export function AvisoLicenca({ licenca }: { licenca: EstadoGuarda }) {
  if (licenca.avisoNivel === 0 && !licenca.bloqueado) return null;
  const critico = licenca.bloqueado || licenca.avisoNivel >= 3;
  const Icone = critico ? ShieldAlert : AlertTriangle;
  return (
    <div
      role={critico ? "alert" : "status"}
      data-testid="aviso-licenca"
      className={`no-print flex flex-wrap items-center gap-x-3 gap-y-1 px-4 md:pr-28 py-2.5 text-sm border-b ${
        critico ? "bg-danger-50 text-danger-700 border-danger-600/20" : "bg-warning-50 text-warning-700 border-warning-600/20"
      }`}
    >
      <Icone className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1">{licenca.mensagem}</span>
      <Link href="/assinatura" className="font-semibold underline shrink-0">
        {critico ? (licenca.estado === "SUSPENSA_FALTA_CONTRATACAO" ? "Contratar agora" : "Regularizar agora") : licenca.estado === "ADESAO_EM_PRAZO" ? "Contratar" : "Ver assinatura"}
      </Link>
    </div>
  );
}
