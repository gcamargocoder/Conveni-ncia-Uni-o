"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import {
  aplicarOverrideAction,
  aprovarCancelamentoAction,
  concederCortesiaAction,
  conciliarAssinaturaAction,
  definirPlanoAction,
  listarPlataformaAction,
  removerOverrideAction,
  reprocessarEventoAction,
} from "@/lib/plataforma/assinaturas-actions";
import { dataBr, reais, ROTULO_ESTADO } from "@/components/assinatura/formatacao";
import { ContratosPlataforma } from "./ContratosPlataforma";
import { AdesaoPlataforma } from "./AdesaoPlataforma";
import { FinanceiroPlataforma } from "./FinanceiroPlataforma";
import { PendenciasPlataforma } from "./PendenciasPlataforma";

type Dados = NonNullable<Awaited<ReturnType<typeof listarPlataformaAction>>>;
type AcaoModal = { tipo: "SUSPENDER" | "LIBERAR" | "REMOVER" | "CANCELAMENTO" | "CORTESIA"; assinaturaId: string; titulo: string; cobrancaId?: string; cliente?: string; parcela?: number };

/** Mesmos limites do servidor (admin.service.ts): a tela só orienta; quem decide é o servidor. */
export const CORTESIA_MIN_DIAS = 1;
export const CORTESIA_MAX_DIAS = 365;
export const JUSTIFICATIVA_MIN = 10;

/** Mensagem do que falta para conceder a cortesia, ou null se os dados estão completos. */
export function validarCortesia(dias: string, justificativa: string): string | null {
  const n = Number(dias);
  if (dias.trim() === "" || !Number.isInteger(n) || n < CORTESIA_MIN_DIAS || n > CORTESIA_MAX_DIAS) return `Informe os dias de cortesia: número inteiro de ${CORTESIA_MIN_DIAS} a ${CORTESIA_MAX_DIAS}.`;
  if (justificativa.trim().length < JUSTIFICATIVA_MIN) return `A justificativa precisa ter pelo menos ${JUSTIFICATIVA_MIN} caracteres (${justificativa.trim().length}/${JUSTIFICATIVA_MIN}).`;
  return null;
}

export const MENSAGEM_SEM_INADIMPLENCIA =
  "Nenhuma assinatura com parcela vencida e não paga. A cortesia só vale para parcela vencida; um cliente que ainda aguarda o primeiro pagamento (ou que ainda não contratou) já tem o acesso liberado.";

/**
 * Administração da plataforma SYSGC (proprietário do SaaS). A autorização é do servidor (sessão da plataforma +
 * e-mail em PLATAFORMA_ADMIN_EMAILS); esta tela apenas exibe o que o servidor devolve. Não carrega dados operacionais. Toda ação manual pede justificativa.
 */
export function PlataformaAdmin() {
  const { mostrar } = useToast();
  const [dados, setDados] = useState<Dados | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [pendente, iniciar] = useTransition();
  const [modal, setModal] = useState<AcaoModal | null>(null);
  const [justificativa, setJustificativa] = useState("");
  const [ate, setAte] = useState("");
  const [efetivo, setEfetivo] = useState("");
  const [diasCortesia, setDiasCortesia] = useState("");
  const [erroModal, setErroModal] = useState<string | null>(null);

  function abrirModal(m: AcaoModal) {
    setJustificativa("");
    setAte("");
    setEfetivo("");
    setDiasCortesia("");
    setErroModal(null);
    setModal(m);
  }
  function fecharModal() {
    setModal(null);
    setErroModal(null);
  }

  const carregar = useCallback(() => {
    void listarPlataformaAction().then((r) => (r.sucesso ? (setDados(r), setErro(null)) : setErro(r.erro ?? "Falha ao carregar.")));
  }, []);
  useEffect(carregar, [carregar]);

  function rodar(fn: () => Promise<{ sucesso: boolean; erro?: string }>, ok: string) {
    iniciar(async () => {
      const r = await fn();
      if (r.sucesso) {
        mostrar("success", ok);
        setModal(null);
        setErroModal(null);
        setJustificativa("");
        setAte("");
        setEfetivo("");
        setDiasCortesia("");
        carregar();
      } else {
        // o erro fica DENTRO do modal (não só no aviso passageiro) para que ninguém ache que o clique não fez nada
        setErroModal(r.erro ?? "Falha.");
        mostrar("danger", r.erro ?? "Falha.");
      }
    });
  }

  function confirmarModal() {
    if (!modal) return;
    const id = modal.assinaturaId;
    if (modal.tipo === "SUSPENDER") rodar(() => aplicarOverrideAction({ assinaturaId: id, estado: "SUSPENSA", motivo: justificativa }), "Assinatura suspensa (registrado).");
    if (modal.tipo === "LIBERAR") rodar(() => aplicarOverrideAction({ assinaturaId: id, estado: "LIBERADA", motivo: justificativa, ate }), "Liberação temporária registrada.");
    if (modal.tipo === "CORTESIA") rodar(() => concederCortesiaAction({ assinaturaId: id, cobrancaId: modal.cobrancaId, dias: Number(diasCortesia), justificativa }), "Prazo de cortesia concedido (registrado).");
    if (modal.tipo === "REMOVER") rodar(() => removerOverrideAction({ assinaturaId: id, motivo: justificativa }), "Ação manual removida (registrado).");
    if (modal.tipo === "CANCELAMENTO") rodar(() => aprovarCancelamentoAction({ assinaturaId: id, efetivoEm: efetivo, justificativa }), "Cancelamento aprovado (registrado).");
  }

  return (
    <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Administração da plataforma</h1>
        <p className="text-slate-500 text-sm">
          Clientes, contratos, cobranças e eventos do Asaas. Toda ação manual exige justificativa e fica registrada.
        </p>
      </header>

      {erro && <Alert variante="danger">{erro}</Alert>}
      {!dados && !erro && <p className="text-sm text-slate-500">Carregando…</p>}

      {dados?.assinaturas && (
        <Card semPadding className="overflow-x-auto" data-testid="inadimplencia">
          <h2 className="px-5 pt-4 pb-1 text-sm font-semibold text-slate-700">Inadimplência e prazo de cortesia</h2>
          <p className="px-5 pb-3 text-xs text-slate-500">A cortesia não quita a parcela, não altera vencimento nem valor e não cancela a recorrência do Asaas. Cada concessão fica registrada para sempre.</p>
          {!dados.assinaturas.some((a) => a.inadimplencia) && <p className="px-5 pb-4 text-sm text-slate-500" data-testid="cortesia-vazio">{MENSAGEM_SEM_INADIMPLENCIA}</p>}
          <div className="flex flex-col divide-y divide-slate-100">
            {dados.assinaturas.filter((a) => a.inadimplencia).map((a) => {
              const i = a.inadimplencia!;
              return (
                <div key={a.assinaturaId} className="px-5 py-3 flex flex-col gap-2 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="font-semibold">
                      {a.organizacao} — parcela {i.parcela} ({reais(i.valorCentavos)})
                      {i.recusada && <span className="ml-2 text-xs font-normal text-warning-700">cobrança automática recusada (contrato vigente)</span>}
                    </p>
                    <Button tamanho="sm" variante="secondary" onClick={() => abrirModal({ tipo: "CORTESIA", assinaturaId: a.assinaturaId, cobrancaId: i.cobrancaId, cliente: a.organizacao, parcela: i.parcela, titulo: "Conceder prazo adicional de cortesia" })}>Conceder cortesia</Button>
                  </div>
                  <dl className="grid grid-cols-2 lg:grid-cols-5 gap-2 text-xs">
                    <div><dt className="text-slate-500">1. Vencimento original</dt><dd className="font-semibold">{dataBr(i.vencimento)}</dd></div>
                    <div><dt className="text-slate-500">2. Fim dos {i.diasTolerancia} dias de tolerância</dt><dd className="font-semibold">{dataBr(i.fimTolerancia)}</dd></div>
                    <div><dt className="text-slate-500">3. Prazo adicional de cortesia</dt><dd className="font-semibold">{i.cortesiaAte ? `até ${dataBr(i.cortesiaAte)}` : "nenhum"}</dd></div>
                    <div><dt className="text-slate-500">4. Data efetiva de suspensão</dt><dd className="font-semibold">{dataBr(i.suspensaoEfetivaEm)}{i.suspensa ? " (já suspenso)" : ""}</dd></div>
                    <div><dt className="text-slate-500">Tolerância transcorrida</dt><dd className="font-semibold">{Math.min(i.diasAtraso, i.diasTolerancia)} de {i.diasTolerancia} dia(s)</dd></div>
                  </dl>
                  {i.cortesias.length > 0 && (
                    <ul className="text-xs text-slate-600 list-disc pl-5">
                      {i.cortesias.map((c) => (
                        <li key={c.id}>
                          +{c.dias} dia(s) por {c.concedidaPorNome} em {c.em.slice(0, 16).replace("T", " ")} — limite {dataBr(c.limiteAnterior)} → {dataBr(c.limiteResultante)}. Justificativa: {c.justificativa}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      )}

      {dados?.notificacoes && dados.notificacoes.length > 0 && (
        <Card semPadding>
          <h2 className="px-5 pt-4 pb-2 text-sm font-semibold text-slate-700">Avisos para a administração</h2>
          <ul className="divide-y divide-slate-100">
            {dados.notificacoes.map((n) => (
              <li key={n.id} className="px-5 py-2 text-sm">
                <p className="font-medium">{n.titulo} <span className="text-xs font-normal text-slate-400">{n.em.slice(0, 16).replace("T", " ")}</span></p>
                <p className="text-xs text-slate-600">{n.mensagem}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {dados?.assinaturas && (
        <Card semPadding className="overflow-x-auto">
          <h2 className="px-5 pt-4 pb-2 text-sm font-semibold text-slate-700">Clientes e assinaturas</h2>
          {dados.assinaturas.length === 0 ? (
            <p className="px-5 pb-5 text-sm text-slate-500">Nenhuma assinatura contratada.</p>
          ) : (
            <table className="w-full text-sm min-w-[900px]">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
                  <th className="px-5 py-2">Cliente</th>
                  <th>Plano</th>
                  <th>Situação</th>
                  <th>Próx. vencimento</th>
                  <th>Parcelas</th>
                  <th>Fim do contrato</th>
                  <th className="pr-5 text-right">Ações</th>
                </tr>
              </thead>
              <tbody>
                {dados.assinaturas.map((a) => (
                  <tr key={a.assinaturaId} className="border-b border-slate-50 align-top">
                    <td className="px-5 py-2 font-medium">
                      {a.organizacao}
                      {a.cancelamentoSolicitado && (
                        <span className="block text-xs text-warning-700" data-testid="cancelamento-pendente">
                          cancelamento solicitado
                          {a.cancelamentoTipo === "RESCISAO_ANTECIPADA" && ` — rescisão antecipada, multa calculada ${reais(a.cancelamentoMultaCentavos)} (tratar MANUALMENTE; nada é cobrado automaticamente)`}
                          {a.cancelamentoTipo === "ARREPENDIMENTO" && " — direito de arrependimento (sem multa; restituição legal manual)"}
                        </span>
                      )}
                      {a.integracaoPendente && <span className="block text-xs text-warning-700">integração Asaas pendente</span>}
                      {a.limiteAsaas && (
                        <span className={`block text-xs ${a.limiteAsaas.status === "NAO_CONFIRMADO" || a.limiteAsaas.status === "PENDENTE" ? "text-warning-700 font-semibold" : "text-slate-500"}`} data-testid="limite-asaas" title={a.limiteAsaas.motivo ?? undefined}>
                          limite de {a.limiteAsaas.esperado ?? 12} cobranças no Asaas: {a.limiteAsaas.status === "CONFIRMADO" ? "confirmado" : a.limiteAsaas.status === "CORRIGIDO" ? "corrigido e confirmado" : a.limiteAsaas.status === "ENDDATE_CONFIRMADO" ? "término confirmado pelo endDate (maxPayments não legível)" : a.limiteAsaas.status === "NAO_CONFIRMADO" ? "NÃO confirmado" : "aguardando verificação"}
                        </span>
                      )}
                      {a.recorrenciaInterrompida && (
                        <span className="block text-xs text-danger-700 font-semibold" data-testid="recorrencia-interrompida-plataforma">
                          recorrência interrompida em {a.recorrenciaInterrompida.inicio.split("-").reverse().join("/")}: {a.recorrenciaInterrompida.vencida ? "prazo vencido" : `suspensão em ${a.recorrenciaInterrompida.suspensaoEm.split("-").reverse().join("/")}`}
                        </span>
                      )}
                      {a.override && <span className="block text-xs text-slate-500">ação manual: {a.override}</span>}
                    </td>
                    <td>{a.plano}{a.ciclo && a.ciclo > 1 ? ` (ciclo ${a.ciclo})` : ""}</td>
                    <td><span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ring-1 ring-inset ${ROTULO_ESTADO[a.estado]?.classe ?? ""}`}>{ROTULO_ESTADO[a.estado]?.texto ?? a.estado}</span></td>
                    <td>{dataBr(a.proximoVencimento)}</td>
                    <td>{a.parcelasPrevistas ? `${a.parcelasPagas}/${a.parcelasPrevistas}` : a.parcelasPagas}</td>
                    <td>{dataBr(a.fimContrato)}</td>
                    <td className="pr-5 py-2">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        <Button variante="secondary" tamanho="sm" disabled={pendente} onClick={() => rodar(() => conciliarAssinaturaAction(a.assinaturaId), "Conciliação executada.")}>Conciliar</Button>
                        {a.override ? (
                          <Button variante="secondary" tamanho="sm" onClick={() => abrirModal({ tipo: "REMOVER", assinaturaId: a.assinaturaId, titulo: "Remover ação manual" })}>Remover ação manual</Button>
                        ) : (
                          <>
                            <Button variante="secondary" tamanho="sm" onClick={() => abrirModal({ tipo: "LIBERAR", assinaturaId: a.assinaturaId, titulo: "Liberar temporariamente" })}>Liberar</Button>
                            <Button variante="danger" tamanho="sm" onClick={() => abrirModal({ tipo: "SUSPENDER", assinaturaId: a.assinaturaId, titulo: "Suspender acesso" })}>Suspender</Button>
                          </>
                        )}
                        {a.cancelamentoSolicitado && <Button variante="secondary" tamanho="sm" onClick={() => abrirModal({ tipo: "CANCELAMENTO", assinaturaId: a.assinaturaId, titulo: "Aprovar cancelamento" })}>Aprovar cancelamento</Button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}

      {dados?.planos && <Planos planos={dados.planos} onSalvo={carregar} />}

      {dados && <AdesaoPlataforma />}
      {dados && <PendenciasPlataforma />}
      {dados?.assinaturas && <ContratosPlataforma assinaturas={dados.assinaturas.map((x) => ({ assinaturaId: x.assinaturaId, organizacao: x.organizacao, plano: x.plano }))} />}
      {dados?.assinaturas && <FinanceiroPlataforma assinaturas={dados.assinaturas.map((x) => ({ assinaturaId: x.assinaturaId, organizacao: x.organizacao, plano: x.plano }))} />}

      {dados?.eventos && (
        <Card semPadding className="overflow-x-auto">
          <h2 className="px-5 pt-4 pb-2 text-sm font-semibold text-slate-700">Eventos recebidos do Asaas</h2>
          <table className="w-full text-sm min-w-[760px]">
            <thead>
              <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
                <th className="px-5 py-2">Recebido</th><th>Evento</th><th>Recurso</th><th>Situação</th><th>Detalhe</th><th className="pr-5 text-right"> </th>
              </tr>
            </thead>
            <tbody>
              {dados.eventos.length === 0 && <tr><td className="px-5 py-3 text-slate-500" colSpan={6}>Nenhum evento recebido.</td></tr>}
              {dados.eventos.map((e) => (
                <tr key={e.id} className="border-b border-slate-50">
                  <td className="px-5 py-2 whitespace-nowrap">{e.recebido_em.slice(0, 16).replace("T", " ")}</td>
                  <td className="font-mono text-xs">{e.tipo}</td>
                  <td className="font-mono text-xs">{e.recurso_id ?? "—"}</td>
                  <td className={e.status === "ERRO" ? "text-danger-700 font-semibold" : ""}>{e.status}</td>
                  <td className="text-xs text-slate-500 max-w-xs truncate" title={e.erro ?? ""}>{e.erro ?? ""}</td>
                  <td className="pr-5 text-right">{(e.status === "ERRO" || e.status === "RECEBIDO") && <Button variante="secondary" tamanho="sm" disabled={pendente} onClick={() => rodar(() => reprocessarEventoAction(e.id), "Evento reprocessado.")}>Reprocessar</Button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {dados?.historico && (
        <Card semPadding className="overflow-x-auto">
          <h2 className="px-5 pt-4 pb-2 text-sm font-semibold text-slate-700">Auditoria: estados, suspensões, regularizações e ações administrativas</h2>
          <table className="w-full text-sm min-w-[760px]">
            <thead>
              <tr className="text-left text-xs text-slate-500 border-y border-slate-100"><th className="px-5 py-2">Quando</th><th>Origem</th><th>Ação / mudança</th><th>Justificativa</th></tr>
            </thead>
            <tbody>
              {dados.historico.map((h) => (
                <tr key={h.id} className="border-b border-slate-50 align-top">
                  <td className="px-5 py-2 whitespace-nowrap">{h.em.slice(0, 16).replace("T", " ")}</td>
                  <td>{h.origem}</td>
                  <td>{h.tipo === "ESTADO" ? `${h.de ?? "—"} → ${h.para}` : h.acao}</td>
                  <td className="text-xs text-slate-600">{h.motivo}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      <Modal
        aberto={modal !== null}
        titulo={modal?.titulo ?? ""}
        onFechar={fecharModal}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" onClick={fecharModal}>Voltar</Button>
            <Button tamanho="sm" disabled={pendente || justificativa.trim().length < JUSTIFICATIVA_MIN || (modal?.tipo === "CORTESIA" && validarCortesia(diasCortesia, justificativa) !== null)} onClick={confirmarModal}>{modal?.tipo === "CORTESIA" ? "Confirmar concessão" : "Confirmar"}</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {modal?.tipo === "CORTESIA" && (
            <Alert variante="info" data-testid="cortesia-resumo">
              Prazo adicional para {modal.cliente ?? "o cliente"}{modal.parcela ? ` (parcela ${modal.parcela})` : ""}. A cortesia não quita a parcela, não altera vencimento nem valor e não cancela a recorrência: só adia a suspensão. A concessão fica registrada na auditoria com o seu nome, o período e a justificativa.
            </Alert>
          )}
          <Input rotulo="Justificativa (mínimo 10 caracteres — fica na auditoria)" value={justificativa} onChange={(e) => setJustificativa(e.target.value)} maxLength={500} />
          {modal?.tipo === "CORTESIA" && <Input rotulo={`Dias adicionais de cortesia (${CORTESIA_MIN_DIAS} a ${CORTESIA_MAX_DIAS})`} type="number" min={CORTESIA_MIN_DIAS} max={CORTESIA_MAX_DIAS} step={1} value={diasCortesia} onChange={(e) => setDiasCortesia(e.target.value)} />}
          {modal?.tipo === "LIBERAR" && <Input rotulo="Liberado até (no máximo 30 dias)" type="date" value={ate} onChange={(e) => setAte(e.target.value)} />}
          {modal?.tipo === "CANCELAMENTO" && <Input rotulo="Cancelamento efetivo em" type="date" value={efetivo} onChange={(e) => setEfetivo(e.target.value)} />}
          {modal?.tipo === "CORTESIA" && validarCortesia(diasCortesia, justificativa) && <p className="text-xs text-slate-500" data-testid="cortesia-pendencia">{validarCortesia(diasCortesia, justificativa)}</p>}
          {erroModal && <Alert variante="danger" data-testid="erro-modal">{erroModal}</Alert>}
        </div>
      </Modal>
    </main>
  );
}

function Planos({ planos, onSalvo }: { planos: NonNullable<Dados["planos"]>; onSalvo: () => void }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [edicao, setEdicao] = useState<Record<string, { valor: string; adesao: string; validada: boolean; motivo: string }>>({});
  const atual = (p: (typeof planos)[number]) =>
    edicao[p.codigo] ?? { valor: p.valor_centavos === null ? "" : (p.valor_centavos / 100).toFixed(2), adesao: p.adesao_centavos === null ? "" : (p.adesao_centavos / 100).toFixed(2), validada: p.politica_validada, motivo: "" };
  const aCentavos = (t: string) => (t.trim() === "" ? null : Math.round(Number(t.replace(",", ".")) * 100));

  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-slate-700">Planos e valores</h2>
      <p className="text-xs text-slate-500">Nenhum valor é presumido: plano sem valor não pode ser contratado. A taxa de adesão (se existir) é separada da mensalidade. A tolerância é fixa: 7 dias corridos após o vencimento (a cortesia é concedida por parcela, na tabela de inadimplência).</p>
      <div className="grid gap-4 lg:grid-cols-2">
        {planos.map((p) => {
          const e = atual(p);
          const set = (parcial: Partial<typeof e>) => setEdicao((s) => ({ ...s, [p.codigo]: { ...e, ...parcial } }));
          return (
            <div key={p.codigo} className="rounded-2xl border border-slate-200 p-4 flex flex-col gap-3">
              <p className="font-semibold">{p.nome}</p>
              <div className="grid grid-cols-2 gap-3">
                <Input rotulo="Mensalidade (R$)" value={e.valor} onChange={(x) => set({ valor: x.target.value })} placeholder="não definido" />
                <Input rotulo="Adesão (R$, opcional)" value={e.adesao} onChange={(x) => set({ adesao: x.target.value })} />
              </div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={e.validada} onChange={(x) => set({ validada: x.target.checked })} /> Política de tolerância validada comercialmente</label>
              <Input rotulo="Justificativa (auditoria)" value={e.motivo} onChange={(x) => set({ motivo: x.target.value })} />
              <Button
                tamanho="sm"
                disabled={pendente || e.motivo.trim().length < 10}
                onClick={() =>
                  iniciar(async () => {
                    const r = await definirPlanoAction({ codigo: p.codigo as "ANUAL" | "MENSAL", valorCentavos: aCentavos(e.valor), adesaoCentavos: aCentavos(e.adesao), politicaValidada: e.validada, motivo: e.motivo });
                    if (r.sucesso) { mostrar("success", "Plano atualizado (registrado)."); setEdicao((s) => { const n = { ...s }; delete n[p.codigo]; return n; }); onSalvo(); }
                    else mostrar("danger", r.erro ?? "Falha.");
                  })
                }
              >
                Salvar plano
              </Button>
              <p className="text-xs text-slate-400">Atual: {reais(p.valor_centavos)} · {p.politica_validada ? "política validada" : "política NÃO validada"}</p>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
