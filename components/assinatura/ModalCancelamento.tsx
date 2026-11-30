"use client";

import { useEffect, useState, useTransition } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import { simularCancelamentoAction, solicitarCancelamentoAction } from "@/lib/licenca/actions";
import type { DemonstrativoCancelamento } from "@/services/licenca/contratacao.service";
import { dataBr, reais } from "./formatacao";

type Tipo = "RESCISAO_ANTECIPADA" | "ARREPENDIMENTO";

/** O botão de confirmar só habilita com motivo e, na rescisão antecipada COM multa, com a ciência do demonstrativo marcada. */
export function podeConfirmarCancelamento(p: { motivo: string; tipo: Tipo; multaCentavos: number; ciente: boolean; pendente: boolean }): boolean {
  if (p.pendente || p.motivo.trim().length < 3) return false;
  if (p.tipo === "RESCISAO_ANTECIPADA" && p.multaCentavos > 0 && p.ciente !== true) return false;
  return true;
}

/** Demonstrativo da multa de 20%, parcela a parcela (apresentação pura). Só informa: nada é cobrado automaticamente. */
export function DemonstrativoMultaView({ demonstrativo }: { demonstrativo: DemonstrativoCancelamento }) {
  const m = demonstrativo.multa;
  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm" data-testid="demonstrativo-multa">
      <p className="font-semibold text-slate-800">Demonstrativo da multa de rescisão antecipada (20%)</p>
      {m.parcelasRestantes.length === 0 ? (
        <p className="mt-1 text-slate-600">Nenhuma mensalidade do compromisso inicial vence depois de hoje: não há multa.</p>
      ) : (
        <>
          <ul className="mt-2 flex flex-col gap-0.5 text-slate-700">
            {m.parcelasRestantes.map((p) => (
              <li key={p.numero} className="flex justify-between gap-3">
                <span>
                  Mensalidade nº {p.numero} — vence em {dataBr(p.vencimento)}
                </span>
                <span className="tabular-nums">{reais(p.valorCentavos)}</span>
              </li>
            ))}
          </ul>
          <p className="mt-2 flex justify-between border-t border-slate-200 pt-2 text-slate-700">
            <span>Saldo das mensalidades restantes</span>
            <span className="tabular-nums">{reais(m.saldoCentavos)}</span>
          </p>
          <p className="flex justify-between font-semibold text-slate-900">
            <span>Multa de {m.percentual}%</span>
            <span className="tabular-nums" data-testid="valor-multa">
              {reais(m.multaCentavos)}
            </span>
          </p>
        </>
      )}
      <p className="mt-2 text-xs text-slate-500">
        O valor é calculado e informado pela SYSGC. Ele <strong>não é cobrado automaticamente</strong>: a SYSGC trata a cobrança, se houver, fora das cobranças das mensalidades. O compromisso inicial vai até {dataBr(demonstrativo.prazoMinimoAte)}.
      </p>
    </div>
  );
}

export function ModalCancelamento({ aberto, onFechar, onConcluido, recorrente }: { aberto: boolean; onFechar: () => void; onConcluido: () => void; recorrente: boolean }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [demo, setDemo] = useState<DemonstrativoCancelamento | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [motivo, setMotivo] = useState("");
  const [tipo, setTipo] = useState<Tipo>("RESCISAO_ANTECIPADA");
  const [ciente, setCiente] = useState(false);

  useEffect(() => {
    if (!aberto) return;
    setDemo(null);
    setErro(null);
    setMotivo("");
    setTipo("RESCISAO_ANTECIPADA");
    setCiente(false);
    let ativo = true;
    void simularCancelamentoAction().then((r) => {
      if (!ativo) return;
      if (r.sucesso && r.demonstrativo) setDemo(r.demonstrativo);
      else setErro(r.erro ?? "Não foi possível calcular o demonstrativo.");
    });
    return () => {
      ativo = false;
    };
  }, [aberto]);

  const antes = demo?.situacao === "ANTES_DO_PRAZO_MINIMO";
  const multa = antes && tipo === "RESCISAO_ANTECIPADA" ? (demo?.multa.multaCentavos ?? 0) : 0;
  const efetivoTipo: Tipo = antes ? tipo : "RESCISAO_ANTECIPADA";

  function confirmar() {
    iniciar(async () => {
      const r = await solicitarCancelamentoAction(motivo, antes ? { tipo, cienteDaMulta: ciente } : {});
      if (!r.sucesso) return mostrar("danger", r.erro ?? "Não foi possível registrar o pedido.");
      mostrar("success", r.repetido ? "O pedido já estava registrado." : r.pendente ? "Pedido registrado. A SYSGC vai analisá-lo." : "Cancelamento registrado.");
      onConcluido();
    });
  }

  return (
    <Modal
      aberto={aberto}
      titulo={antes ? "Cancelamento antecipado" : "Cancelar assinatura"}
      onFechar={onFechar}
      rodape={
        <>
          <Button variante="secondary" tamanho="sm" onClick={onFechar}>
            Manter assinatura
          </Button>
          <Button variante="danger" tamanho="sm" disabled={!demo || !podeConfirmarCancelamento({ motivo, tipo: efetivoTipo, multaCentavos: multa, ciente, pendente })} onClick={confirmar} data-testid="confirmar-cancelamento">
            {antes && tipo === "ARREPENDIMENTO" ? "Exercer o direito de arrependimento" : "Pedir o cancelamento"}
          </Button>
        </>
      }
    >
      {erro && <Alert variante="danger">{erro}</Alert>}
      {!demo && !erro && <p className="text-sm text-slate-500">Calculando o demonstrativo…</p>}
      {demo && (
        <div className="flex flex-col gap-3">
          {antes ? (
            <>
              <p className="text-sm text-slate-600">
                O compromisso inicial de 12 meses vai até {dataBr(demo.prazoMinimoAte)}. O pedido <strong>não encerra nada na hora</strong>: ele fica registrado e a SYSGC o trata. Seu acesso e as cobranças seguem normais até a decisão.
              </p>
              {demo.arrependimentoAte && (
                <fieldset className="flex flex-col gap-2 text-sm">
                  <legend className="font-semibold text-slate-700">Que tipo de pedido é este?</legend>
                  <label className="flex items-start gap-2">
                    <input type="radio" name="tipo-cancelamento" checked={tipo === "ARREPENDIMENTO"} onChange={() => setTipo("ARREPENDIMENTO")} className="mt-1" data-testid="tipo-arrependimento" />
                    <span>
                      <strong>Direito de arrependimento</strong> (até {dataBr(demo.arrependimentoAte)}, 7 dias da contratação): <strong>sem multa</strong>.
                    </span>
                  </label>
                  <label className="flex items-start gap-2">
                    <input type="radio" name="tipo-cancelamento" checked={tipo === "RESCISAO_ANTECIPADA"} onChange={() => setTipo("RESCISAO_ANTECIPADA")} className="mt-1" data-testid="tipo-rescisao" />
                    <span>
                      <strong>Cancelamento antecipado</strong>: com multa de 20% sobre as mensalidades restantes do compromisso inicial.
                    </span>
                  </label>
                </fieldset>
              )}
              {tipo === "RESCISAO_ANTECIPADA" && <DemonstrativoMultaView demonstrativo={demo} />}
              {tipo === "RESCISAO_ANTECIPADA" && multa > 0 && (
                <label className="flex items-start gap-2 text-sm rounded-xl border border-slate-200 bg-white p-3">
                  <input type="checkbox" checked={ciente} onChange={(e) => setCiente(e.target.checked)} className="mt-1" data-testid="ciente-multa" />
                  <span>Vi o demonstrativo e estou ciente da multa de {reais(multa)}, que será calculada e informada pela SYSGC e tratada fora das cobranças automáticas.</span>
                </label>
              )}
            </>
          ) : (
            <p className="text-sm text-slate-600">
              {recorrente ? "O compromisso inicial de 12 meses já foi cumprido: não há multa. As cobranças futuras serão interrompidas; contratos, parcelas, pagamentos e histórico ficam preservados e o acesso segue até o fim do período já pago." : "O pedido será registrado e analisado conforme o contrato. O acesso continua normal enquanto isso."}
            </p>
          )}
          <Input rotulo="Motivo do cancelamento" value={motivo} onChange={(e) => setMotivo(e.target.value)} maxLength={300} />
        </div>
      )}
    </Modal>
  );
}
