"use client";

import { useTransition } from "react";
import { Download, FileText } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { useToast } from "@/components/ui/ToastProvider";
import { baixarArquivoBase64 } from "@/components/contrato/baixar";
import { baixarContratoAceitoAction } from "@/lib/licenca/contrato-actions";
import type { AceiteResumo } from "@/services/licenca/aceite.service";
import { dataBr, reais } from "./formatacao";

const SITUACAO: Record<AceiteResumo["situacao"], string> = {
  AGUARDANDO_USO: "aceito, aguardando o pagamento",
  EM_CHECKOUT: "aceito, em contratação",
  EM_CONTRATO: "em contrato",
};

/**
 * Contratos aceitos da organização: o mais recente aparece como vigente e os demais formam o histórico. Cada um tem o download
 * da CÓPIA EXATA aceita (PDF). Fica na tela Assinatura, que continua disponível durante a suspensão.
 */
export function ContratosAceitos({ contratos }: { contratos: AceiteResumo[] }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();

  function baixar(id: string) {
    iniciar(async () => {
      const r = await baixarContratoAceitoAction(id);
      if (!r.sucesso || !r.arquivo) return mostrar("danger", r.erro ?? "Não foi possível baixar o contrato.");
      baixarArquivoBase64(r.arquivo);
    });
  }

  return (
    <Card className="flex flex-col gap-3" data-testid="contratos-aceitos">
      <h2 className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
        <FileText className="w-4 h-4" /> Contratos aceitos
      </h2>
      {contratos.length === 0 ? (
        <p className="text-sm text-slate-500">Nenhum contrato aceito ainda. O contrato é apresentado, na íntegra, antes de contratar um plano.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-slate-100">
          {contratos.map((c, i) => (
            <li key={c.id} className="py-3 flex flex-wrap items-center justify-between gap-3" data-testid="contrato-aceito">
              <div className="min-w-0">
                <p className="font-semibold text-slate-900">
                  {c.planoNome} — {reais(c.valorMensalCentavos)} / mês
                  {i === 0 && <span className="ml-2 text-xs font-semibold text-brand-700">vigente</span>}
                </p>
                <p className="text-xs text-slate-500">
                  Versão {c.versao} · aceito em {dataBr(c.dataReferencia)} · {c.finalidade === "RENOVACAO" ? "renovação" : "contratação"} · {SITUACAO[c.situacao]}
                </p>
                <p className="text-xs text-slate-400 break-all">SHA-256 {c.sha256.slice(0, 16)}…</p>
              </div>
              <Button variante="secondary" tamanho="sm" type="button" disabled={pendente} onClick={() => baixar(c.id)} aria-label={`Baixar o contrato aceito, versão ${c.versao}, em PDF`}>
                <Download className="w-4 h-4" /> Baixar PDF
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
