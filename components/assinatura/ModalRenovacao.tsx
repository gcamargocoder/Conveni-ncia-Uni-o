"use client";

import { useEffect, useState, useTransition } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import { LeituraContrato } from "@/components/contrato/LeituraContrato";
import { renovarContratoAction } from "@/lib/licenca/actions";
import { aceitarRenovacaoAction, prepararRenovacaoAction } from "@/lib/licenca/contrato-actions";
import type { PreviaContrato } from "@/services/licenca/aceite.service";
import { reais } from "./formatacao";

/**
 * Renovação do Plano A = NOVO contrato de 12 meses. Mostra o contrato integral, exige a caixa marcada (sempre desmarcada ao
 * abrir) e só então registra o aceite e renova. Nenhuma renovação acontece sem o aceite registrado no servidor.
 */
export function ModalRenovacao({ aberto, onFechar, onRenovado }: { aberto: boolean; onFechar: () => void; onRenovado: () => void }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [contrato, setContrato] = useState<PreviaContrato | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [aceite, setAceite] = useState(false);

  useEffect(() => {
    if (!aberto) return;
    setAceite(false);
    setContrato(null);
    setErro(null);
    let ativo = true;
    void prepararRenovacaoAction().then((r) => {
      if (!ativo) return;
      if (r.sucesso && r.contrato) setContrato(r.contrato);
      else setErro(r.erro ?? "Não foi possível carregar o contrato.");
    });
    return () => {
      ativo = false;
    };
  }, [aberto]);

  function confirmar() {
    if (!contrato || !aceite) return;
    iniciar(async () => {
      const a = await aceitarRenovacaoAction({ versao: contrato.versao, hash: contrato.sha256, aceite: true });
      if (!a.sucesso || !a.aceiteId) return mostrar("danger", a.erro ?? "Não foi possível registrar o aceite.");
      const r = await renovarContratoAction(a.aceiteId);
      if (!r.sucesso) return mostrar("danger", r.erro ?? "Não foi possível renovar.");
      mostrar("success", "Renovação registrada.");
      onRenovado();
    });
  }

  return (
    <Modal
      aberto={aberto}
      titulo="Renovar por mais 12 meses"
      onFechar={onFechar}
      rodape={
        <>
          <Button variante="secondary" tamanho="sm" onClick={onFechar}>
            Voltar
          </Button>
          <Button tamanho="sm" disabled={!contrato || !aceite || pendente} onClick={confirmar} data-testid="confirmar-renovacao">
            Aceitar e renovar
          </Button>
        </>
      }
    >
      {erro && <Alert variante="danger">{erro}</Alert>}
      {!contrato && !erro && <p className="text-sm text-slate-500">Carregando o contrato…</p>}
      {contrato && (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-slate-600">
            Um novo contrato de 12 mensalidades ({reais(contrato.plano.valorMensalCentavos)} / mês) começa quando o atual terminar. Leia o contrato integral e confirme o aceite.
          </p>
          <LeituraContrato contrato={contrato} id="contrato-renovacao" />
          <label className="flex items-start gap-2 text-sm rounded-xl border border-slate-200 bg-slate-50 p-3">
            <input type="checkbox" checked={aceite} onChange={(e) => setAceite(e.target.checked)} className="mt-1" data-testid="aceite-renovacao" />
            <span>{contrato.checkboxTexto}</span>
          </label>
        </div>
      )}
    </Modal>
  );
}
