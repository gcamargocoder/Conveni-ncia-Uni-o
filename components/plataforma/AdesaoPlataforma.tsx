"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import { concederCortesiaAdesaoAction, listarAdesaoPlataformaAction } from "@/lib/plataforma/adesao-actions";
import type { EtapaComercial, LinhaAdesaoPlataforma } from "@/services/licenca/adesao-plataforma.service";
import { validarCortesia } from "./PlataformaAdmin";

export const ROTULO_ETAPA: Record<EtapaComercial, string> = {
  PRECADASTRO_PENDENTE: "Pré-cadastro pendente",
  PRAZO_NAO_INICIADO: "Prazo ainda não iniciado",
  ADESAO_EM_ANDAMENTO: "Adesão em andamento",
  CONTRATACAO_INICIADA: "Contratação iniciada",
  PAGAMENTO_AGUARDANDO_CONFIRMACAO: "Pagamento aguardando confirmação",
  CORTESIA_INICIAL_ATIVA: "Cortesia inicial ativa",
  SUSPENSA_FALTA_CONTRATACAO: "Suspenso por falta de contratação",
  CONTRATACAO_CONFIRMADA: "Contratação confirmada",
  ASSINATURA_REGULAR: "Assinatura regular",
  SUSPENSA_INADIMPLENCIA: "Suspenso por inadimplência",
  CORTESIA_ASSINATURA: "Cortesia de assinatura (parcela)",
};

const dh = (iso: string | null) => (iso ? new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" }) : "—");

export const MENSAGEM_ADESAO_INATIVA = "A adesão obrigatória está DESLIGADA neste ambiente: nenhum prazo é contado e nada é suspenso por falta de contratação.";

/** Linha da tabela (apresentação pura, testável sem navegador). */
export function LinhaAdesao({ l, onCortesia }: { l: LinhaAdesaoPlataforma; onCortesia?: (l: LinhaAdesaoPlataforma) => void }) {
  const podeConceder = !["CONTRATACAO_CONFIRMADA", "ASSINATURA_REGULAR", "SUSPENSA_INADIMPLENCIA", "CORTESIA_ASSINATURA"].includes(l.etapa);
  return (
    <tr className="border-b border-slate-50 align-top" data-testid="linha-adesao">
      <td className="px-5 py-2">
        <p className="font-semibold">{l.organizacao}</p>
        <p className="text-xs text-slate-500">{l.preCadastroCompleto ? "Pré-cadastro completo" : `Pré-cadastro: falta ${l.preCadastroFaltando.join(", ") || "dados"}`}</p>
      </td>
      <td className="py-2" data-testid="etapa-adesao">{ROTULO_ETAPA[l.etapa]}</td>
      <td className="py-2 text-xs">
        <p>Início: {dh(l.exigidaEm)}</p>
        <p>Prazo original: {dh(l.prazoOriginalAte)}</p>
        <p>
          Prazo efetivo: {dh(l.prazoEfetivoAte)}
          {l.prorrogado ? " (prorrogado)" : ""}
        </p>
        {l.diasRestantes !== null && <p>Restam: {l.diasRestantes} dia(s)</p>}
      </td>
      <td className="py-2 text-xs">
        <p>{l.plano ?? "Sem plano"}</p>
        <p>{l.situacaoPagamento}</p>
      </td>
      <td className="py-2 pr-5 text-right">
        {podeConceder && onCortesia && (
          <Button tamanho="sm" variante="secondary" onClick={() => onCortesia(l)} aria-label={`Conceder cortesia de adesão a ${l.organizacao}`}>
            Cortesia de adesão
          </Button>
        )}
      </td>
    </tr>
  );
}

/** Adesão obrigatória dos clientes + cortesia de ADESÃO INICIAL (distinta da cortesia de parcela vencida). */
export function AdesaoPlataforma() {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [linhas, setLinhas] = useState<LinhaAdesaoPlataforma[] | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [alvo, setAlvo] = useState<LinhaAdesaoPlataforma | null>(null);
  const [dias, setDias] = useState("");
  const [just, setJust] = useState("");
  const [erroModal, setErroModal] = useState<string | null>(null);

  const carregar = useCallback(() => {
    void listarAdesaoPlataformaAction().then((r) => (r.sucesso ? (setLinhas(r.linhas ?? []), setErro(null)) : setErro(r.erro ?? "Falha ao carregar a adesão.")));
  }, []);
  useEffect(() => carregar(), [carregar]);

  const abrir = (l: LinhaAdesaoPlataforma) => {
    setAlvo(l);
    setDias("");
    setJust("");
    setErroModal(null);
  };
  const invalido = validarCortesia(dias, just);

  function confirmar() {
    if (!alvo || invalido) return setErroModal(invalido);
    iniciar(async () => {
      const r = await concederCortesiaAdesaoAction({ organizacaoId: alvo.organizacaoId, dias: Number(dias), justificativa: just });
      if (!r.sucesso) return setErroModal(r.erro ?? "Não foi possível conceder a cortesia.");
      mostrar("success", `Cortesia de adesão concedida até ${dh(r.limiteResultante ?? null)}.`);
      setAlvo(null);
      carregar();
    });
  }

  return (
    <>
      <Card semPadding className="overflow-x-auto" data-testid="adesao-plataforma">
        <div className="px-5 pt-4 pb-2">
          <h2 className="text-sm font-semibold text-slate-700">Adesão dos clientes</h2>
          <p className="text-xs text-slate-500">Prazo de 5 dias corridos para contratar, a partir da primeira apresentação da exigência. A cortesia de adesão só prorroga esse prazo: não marca pagamento, não cria assinatura e não altera valores.</p>
        </div>
        {erro && (
          <div className="px-5 pb-3">
            <Alert variante="danger">{erro}</Alert>
          </div>
        )}
        {linhas && linhas.length > 0 && !linhas[0].politicaAtiva && (
          <div className="px-5 pb-3">
            <Alert variante="info" data-testid="adesao-inativa">
              {MENSAGEM_ADESAO_INATIVA}
            </Alert>
          </div>
        )}
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
              <th className="px-5 py-2">Cliente</th>
              <th className="py-2">Situação</th>
              <th className="py-2">Prazo</th>
              <th className="py-2">Plano e pagamento</th>
              <th className="py-2 pr-5 text-right">Ação</th>
            </tr>
          </thead>
          <tbody>
            {linhas && linhas.length === 0 && (
              <tr>
                <td className="px-5 py-3 text-slate-500" colSpan={5}>
                  Nenhum cliente cadastrado ainda.
                </td>
              </tr>
            )}
            {linhas?.map((l) => (
              <LinhaAdesao key={l.organizacaoId} l={l} onCortesia={abrir} />
            ))}
          </tbody>
        </table>
        {linhas?.some((l) => l.cortesias.length > 0 || l.historico.length > 0) && (
          <div className="px-5 py-3 text-xs text-slate-600" data-testid="adesao-historico">
            <p className="font-semibold">Histórico de adesão e cortesias</p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {linhas.flatMap((l) => l.historico.map((h, i) => <li key={`${l.organizacaoId}-${i}`}>{dh(h.em)} · {l.organizacao} · {h.acao}{h.motivo ? ` — ${h.motivo}` : ""}</li>))}
            </ul>
          </div>
        )}
      </Card>

      <Modal aberto={!!alvo} titulo={alvo ? `Cortesia de adesão — ${alvo.organizacao}` : ""} onFechar={() => setAlvo(null)} bloqueado={pendente} rodape={<><Button variante="secondary" tamanho="sm" onClick={() => setAlvo(null)} disabled={pendente}>Cancelar</Button><Button tamanho="sm" onClick={confirmar} disabled={pendente || !!invalido} carregando={pendente}>Confirmar concessão</Button></>}>
        {alvo && (
          <div className="flex flex-col gap-3">
            <p className="text-xs text-slate-600" data-testid="adesao-resumo">
              Prazo original: {dh(alvo.prazoOriginalAte)} · Prazo atual: {dh(alvo.prazoEfetivoAte)}. A cortesia soma os dias ao prazo atual (ou a hoje, se já venceu); não reinicia a contagem.
            </p>
            {erroModal && <Alert variante="danger" data-testid="erro-modal-adesao">{erroModal}</Alert>}
            <Input rotulo="Dias de cortesia (1 a 365)" type="number" min={1} max={365} value={dias} onChange={(e) => { setDias(e.target.value); setErroModal(null); }} />
            <Input rotulo="Justificativa (mínimo de 10 caracteres)" value={just} onChange={(e) => { setJust(e.target.value); setErroModal(null); }} maxLength={500} />
            {invalido && <p className="text-xs text-slate-500" data-testid="adesao-pendencia">{invalido}</p>}
          </div>
        )}
      </Modal>
    </>
  );
}
