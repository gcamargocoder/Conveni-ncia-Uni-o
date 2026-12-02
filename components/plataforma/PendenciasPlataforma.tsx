"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import { useToast } from "@/components/ui/ToastProvider";
import { reais } from "@/components/assinatura/formatacao";
import { iniciarAnalisePendenciaAction, listarPendenciasAction, registrarDecisaoPendenciaAction } from "@/lib/plataforma/pendencias-actions";
import type { DecisaoPendencia, LinhaPendencia } from "@/services/licenca/pendencia.service";

export const ROTULO_TIPO_PENDENCIA: Record<LinhaPendencia["tipo"], string> = {
  ASSINATURA_COM_CONTRATO_VIGENTE: "Assinatura de outro Checkout com contrato vigente",
  ASSINATURA_FORA_DA_JANELA: "Assinatura de Checkout antigo (fora da janela de vínculo)",
  ASSINATURA_DIVERGENTE: "Assinatura com valor ou ciclo diferente do contratado",
  CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA: "Checkout antigo pago depois de substituído",
  CHECKOUT_PAGO_SEM_CONTRATO: "Checkout pago sem assinatura/cobrança",
};
export const ROTULO_SITUACAO_PENDENCIA: Record<LinhaPendencia["situacao"], string> = {
  ABERTA: "Aberta",
  EM_ANALISE: "Em análise",
  RESOLVIDA: "Resolvida",
  DESCARTADA_COM_JUSTIFICATIVA: "Descartada com justificativa",
};
export const ROTULO_DECISAO: Record<DecisaoPendencia, string> = {
  MANTER_CONTRATO_VIGENTE: "Manter o contrato vigente (o pagamento extra será tratado fora do sistema)",
  APROVEITAR_COMO_CONTRATACAO: "Aproveitar como contratação (será regularizada manualmente)",
  SEM_ACAO_NECESSARIA: "Sem ação necessária",
  TRATADA_FORA_DO_SISTEMA: "Tratada fora do sistema (estorno ou ajuste feito pela SYSGC)",
};
const hora = (iso: string | null) => (iso ? new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" }) : "—");

/**
 * Pendências de conciliação (painel SYSGC). O sistema só mostra o que aconteceu e REGISTRA a decisão do administrador, com justificativa:
 * nada aqui estorna, cancela, cobra, cria contrato ou libera acesso. Toda ação fica no histórico da pendência e na auditoria da plataforma.
 */
export function PendenciasPlataforma() {
  const { mostrar } = useToast();
  const [linhas, setLinhas] = useState<LinhaPendencia[] | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [todas, setTodas] = useState(false);
  const [pendente, iniciar] = useTransition();
  const [decidindo, setDecidindo] = useState<LinhaPendencia | null>(null);
  const [decisao, setDecisao] = useState<DecisaoPendencia>("SEM_ACAO_NECESSARIA");
  const [final, setFinal] = useState<"RESOLVIDA" | "DESCARTADA_COM_JUSTIFICATIVA">("RESOLVIDA");
  const [justificativa, setJustificativa] = useState("");
  const [aberta, setAberta] = useState<string | null>(null);
  const [tipo, setTipo] = useState<"" | LinhaPendencia["tipo"]>("");

  const carregar = useCallback(() => {
    void listarPendenciasAction({ somenteAbertas: !todas }).then((r) => (r.sucesso ? (setLinhas(r.pendencias ?? []), setErro(null)) : setErro(r.erro ?? "Falha ao carregar.")));
  }, [todas]);
  useEffect(carregar, [carregar]);

  function rodar(fn: () => Promise<{ sucesso: boolean; erro?: string }>, ok: string) {
    iniciar(async () => {
      const r = await fn();
      if (r.sucesso) {
        mostrar("success", ok);
        setDecidindo(null);
        setJustificativa("");
        carregar();
      } else mostrar("danger", r.erro ?? "Falha.");
    });
  }

  // Ordem: o que precisa de decisão primeiro e, dentro disso, dinheiro confirmado antes e o mais antigo antes.
  const visiveis = (linhas ?? [])
    .filter((p) => !tipo || p.tipo === tipo)
    .sort((a, b) => Number(!!b.valorCentavos) - Number(!!a.valorCentavos) || a.criadaEm.localeCompare(b.criadaEm));
  const abertas = (linhas ?? []).filter((p) => p.situacao === "ABERTA" || p.situacao === "EM_ANALISE");
  const comValor = abertas.filter((p) => p.valorCentavos).length;

  return (
    <Card semPadding className="overflow-x-auto" data-testid="pendencias-conciliacao">
      <div className="px-5 pt-4 pb-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-700">Pendências de conciliação</h2>
          {linhas && (
            <p className="text-xs text-slate-600" aria-live="polite" data-testid="pendencias-resumo">
              {abertas.length} a tratar{comValor > 0 ? `, ${comValor} com valor confirmado` : ""}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Select rotulo="Tipo" value={tipo} onChange={(e) => setTipo(e.target.value as "" | LinhaPendencia["tipo"])} className="min-w-[14rem]">
            <option value="">Todos os tipos</option>
            {(Object.keys(ROTULO_TIPO_PENDENCIA) as LinhaPendencia["tipo"][]).map((t) => (
              <option key={t} value={t}>
                {ROTULO_TIPO_PENDENCIA[t]}
              </option>
            ))}
          </Select>
          <label className="text-sm text-slate-700 flex items-center gap-2 min-h-11">
            <input type="checkbox" className="w-4 h-4" checked={todas} onChange={(e) => setTodas(e.target.checked)} /> Mostrar também as encerradas
          </label>
        </div>
      </div>
      <p className="px-5 pb-3 text-xs text-slate-500">
        Ocorrências do Checkout que envolvem pagamento e que o sistema não resolve sozinho. Aqui só se registra a análise e a decisão: nada é estornado, cancelado ou cobrado pelo sistema, e nenhum acesso é liberado.
      </p>
      {erro && (
        <div className="px-5 pb-3">
          <Alert variante="danger">{erro}</Alert>
        </div>
      )}
      {!linhas && !erro && <p className="px-5 pb-4 text-sm text-slate-500">Carregando…</p>}
      {linhas && visiveis.length === 0 && (
        <p className="px-5 pb-4 text-sm text-slate-500" data-testid="pendencias-vazio">
          {linhas.length === 0 ? "Nenhuma pendência de conciliação." : "Nenhuma pendência deste tipo."}
        </p>
      )}
      {linhas && visiveis.length > 0 && (
        <ul className="flex flex-col divide-y divide-slate-100">
          {visiveis.map((p) => (
            <li key={p.id} className="px-5 py-3 flex flex-col gap-2 text-sm" data-testid="pendencia">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-semibold">
                    {p.organizacao ?? "Organização não identificada"} — {ROTULO_TIPO_PENDENCIA[p.tipo]}
                  </p>
                  <p className="text-xs text-slate-600">{p.motivo}</p>
                </div>
                <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${p.situacao === "ABERTA" ? "ring-warning-600/40 bg-warning-50 text-warning-700" : p.situacao === "EM_ANALISE" ? "ring-brand-600/40 bg-brand-50 text-brand-700" : "ring-slate-300 text-slate-600"}`}>
                  {ROTULO_SITUACAO_PENDENCIA[p.situacao]}
                </span>
              </div>
              <dl className="grid grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
                <div>
                  <dt className="text-slate-500">Ocorrência</dt>
                  <dd className="font-semibold">{hora(p.ocorridaEm ?? p.criadaEm)}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Valor confirmado</dt>
                  <dd className={p.valorCentavos ? "font-bold text-slate-900" : "font-semibold text-slate-500"}>{p.valorCentavos ? reais(p.valorCentavos) : "não confirmado"}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Evento</dt>
                  <dd className="font-semibold break-all">{p.eventoTipo ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Responsável</dt>
                  <dd className="font-semibold">{p.responsavel ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Checkout</dt>
                  <dd className="font-semibold break-all">{p.asaasCheckoutId ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Assinatura</dt>
                  <dd className="font-semibold break-all">{p.asaasSubscriptionId ?? "—"}</dd>
                </div>
                <div>
                  <dt className="text-slate-500">Cobrança</dt>
                  <dd className="font-semibold break-all">{p.asaasPaymentId ?? "—"}</dd>
                </div>
                {p.decisao && (
                  <div>
                    <dt className="text-slate-500">Decisão</dt>
                    <dd className="font-semibold">{ROTULO_DECISAO[p.decisao]}</dd>
                  </div>
                )}
              </dl>
              {p.justificativa && <p className="text-xs text-slate-600">Justificativa: {p.justificativa}</p>}
              <div className="flex flex-wrap gap-2">
                {p.situacao === "ABERTA" && (
                  <Button variante="secondary" tamanho="sm" disabled={pendente} onClick={() => rodar(() => iniciarAnalisePendenciaAction({ pendenciaId: p.id }), "Análise iniciada (registrado).")}>
                    Iniciar análise
                  </Button>
                )}
                {(p.situacao === "ABERTA" || p.situacao === "EM_ANALISE") && (
                  <Button tamanho="sm" disabled={pendente} onClick={() => setDecidindo(p)}>
                    Registrar decisão
                  </Button>
                )}
                <Button variante="ghost" tamanho="sm" onClick={() => setAberta(aberta === p.id ? null : p.id)}>
                  {aberta === p.id ? "Ocultar histórico" : "Ver histórico"}
                </Button>
              </div>
              {aberta === p.id && (
                <ul className="text-xs text-slate-600 list-disc pl-5" data-testid="pendencia-historico">
                  {p.historico.map((h) => (
                    <li key={h.id}>
                      {hora(h.em)} — {h.acao.replace(/_/g, " ").toLowerCase()}
                      {h.deSituacao || h.paraSituacao ? ` (${h.deSituacao ?? "—"} → ${h.paraSituacao ?? "—"})` : ""}
                      {h.responsavel ? ` por ${h.responsavel}` : ""}
                      {h.justificativa ? `: ${h.justificativa}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}

      <Modal
        aberto={decidindo !== null}
        titulo="Registrar decisão da pendência"
        onFechar={() => setDecidindo(null)}
        bloqueado={pendente}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" disabled={pendente} onClick={() => setDecidindo(null)}>
              Voltar
            </Button>
            <Button
              tamanho="sm"
              disabled={pendente || justificativa.trim().length < 10}
              onClick={() => decidindo && rodar(() => registrarDecisaoPendenciaAction({ pendenciaId: decidindo.id, decisao, justificativa, situacaoFinal: final }), "Decisão registrada.")}
            >
              Confirmar
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="text-xs text-slate-500">Isto apenas REGISTRA a decisão. Qualquer estorno, cancelamento ou ajuste financeiro é feito por você fora do sistema.</p>
          <Select rotulo="Decisão" value={decisao} onChange={(e) => setDecisao(e.target.value as DecisaoPendencia)}>
            {(Object.keys(ROTULO_DECISAO) as DecisaoPendencia[]).map((d) => (
              <option key={d} value={d}>
                {ROTULO_DECISAO[d]}
              </option>
            ))}
          </Select>
          <Select rotulo="Situação final" value={final} onChange={(e) => setFinal(e.target.value as "RESOLVIDA" | "DESCARTADA_COM_JUSTIFICATIVA")}>
            <option value="RESOLVIDA">Resolvida</option>
            <option value="DESCARTADA_COM_JUSTIFICATIVA">Descartada com justificativa</option>
          </Select>
          <Input rotulo="Justificativa (mínimo 10 caracteres — fica na auditoria)" value={justificativa} onChange={(e) => setJustificativa(e.target.value)} maxLength={1000} />
        </div>
      </Modal>
    </Card>
  );
}
