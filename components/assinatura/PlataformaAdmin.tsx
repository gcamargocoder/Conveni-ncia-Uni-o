"use client";

import { useCallback, useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import {
  aplicarOverrideAction,
  aprovarCancelamentoAction,
  conciliarAssinaturaAction,
  definirPlanoAction,
  listarPlataformaAction,
  removerOverrideAction,
  reprocessarEventoAction,
} from "@/lib/licenca/admin-actions";
import { dataBr, reais, ROTULO_ESTADO } from "./formatacao";

type Dados = NonNullable<Awaited<ReturnType<typeof listarPlataformaAction>>>;
type AcaoModal = { tipo: "SUSPENDER" | "LIBERAR" | "REMOVER" | "CANCELAMENTO"; assinaturaId: string; titulo: string };

/**
 * Administração da plataforma (proprietário do SaaS). A autorização é do servidor (papel admin + e-mail em
 * PLATAFORMA_ADMIN_EMAILS); esta tela apenas exibe o que o servidor devolve. Toda ação manual pede justificativa.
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
        setJustificativa("");
        setAte("");
        setEfetivo("");
        carregar();
      } else mostrar("danger", r.erro ?? "Falha.");
    });
  }

  function confirmarModal() {
    if (!modal) return;
    const id = modal.assinaturaId;
    if (modal.tipo === "SUSPENDER") rodar(() => aplicarOverrideAction({ assinaturaId: id, estado: "SUSPENSA", motivo: justificativa }), "Assinatura suspensa (registrado).");
    if (modal.tipo === "LIBERAR") rodar(() => aplicarOverrideAction({ assinaturaId: id, estado: "LIBERADA", motivo: justificativa, ate }), "Liberação temporária registrada.");
    if (modal.tipo === "REMOVER") rodar(() => removerOverrideAction({ assinaturaId: id, motivo: justificativa }), "Ação manual removida (registrado).");
    if (modal.tipo === "CANCELAMENTO") rodar(() => aprovarCancelamentoAction({ assinaturaId: id, efetivoEm: efetivo, justificativa }), "Cancelamento aprovado (registrado).");
  }

  return (
    <main className="max-w-6xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
      <header>
        <h1 className="text-2xl font-bold tracking-tight text-slate-900">Administração da plataforma</h1>
        <p className="text-slate-500 text-sm">
          Clientes, contratos, cobranças e eventos do Asaas. Toda ação manual exige justificativa e fica registrada. <Link href="/assinatura" className="font-semibold text-brand-700">Voltar à Assinatura</Link>
        </p>
      </header>

      {erro && <Alert variante="danger">{erro}</Alert>}
      {!dados && !erro && <p className="text-sm text-slate-500">Carregando…</p>}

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
                      {a.cancelamentoSolicitado && <span className="block text-xs text-warning-700">cancelamento solicitado</span>}
                      {a.integracaoPendente && <span className="block text-xs text-warning-700">integração Asaas pendente</span>}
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
                          <Button variante="secondary" tamanho="sm" onClick={() => setModal({ tipo: "REMOVER", assinaturaId: a.assinaturaId, titulo: "Remover ação manual" })}>Remover ação manual</Button>
                        ) : (
                          <>
                            <Button variante="secondary" tamanho="sm" onClick={() => setModal({ tipo: "LIBERAR", assinaturaId: a.assinaturaId, titulo: "Liberar temporariamente" })}>Liberar</Button>
                            <Button variante="danger" tamanho="sm" onClick={() => setModal({ tipo: "SUSPENDER", assinaturaId: a.assinaturaId, titulo: "Suspender acesso" })}>Suspender</Button>
                          </>
                        )}
                        {a.cancelamentoSolicitado && <Button variante="secondary" tamanho="sm" onClick={() => setModal({ tipo: "CANCELAMENTO", assinaturaId: a.assinaturaId, titulo: "Aprovar cancelamento" })}>Aprovar cancelamento</Button>}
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
        onFechar={() => setModal(null)}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" onClick={() => setModal(null)}>Voltar</Button>
            <Button tamanho="sm" disabled={pendente || justificativa.trim().length < 10} onClick={confirmarModal}>Confirmar</Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <Input rotulo="Justificativa (mínimo 10 caracteres — fica na auditoria)" value={justificativa} onChange={(e) => setJustificativa(e.target.value)} maxLength={500} />
          {modal?.tipo === "LIBERAR" && <Input rotulo="Liberado até (no máximo 30 dias)" type="date" value={ate} onChange={(e) => setAte(e.target.value)} />}
          {modal?.tipo === "CANCELAMENTO" && <Input rotulo="Cancelamento efetivo em" type="date" value={efetivo} onChange={(e) => setEfetivo(e.target.value)} />}
        </div>
      </Modal>
    </main>
  );
}

function Planos({ planos, onSalvo }: { planos: NonNullable<Dados["planos"]>; onSalvo: () => void }) {
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [edicao, setEdicao] = useState<Record<string, { valor: string; adesao: string; aviso: string; susp: string; validada: boolean; motivo: string }>>({});
  const atual = (p: (typeof planos)[number]) =>
    edicao[p.codigo] ?? { valor: p.valor_centavos === null ? "" : (p.valor_centavos / 100).toFixed(2), adesao: p.adesao_centavos === null ? "" : (p.adesao_centavos / 100).toFixed(2), aviso: String(p.dias_aviso_atraso), susp: String(p.dias_suspensao), validada: p.politica_validada, motivo: "" };
  const aCentavos = (t: string) => (t.trim() === "" ? null : Math.round(Number(t.replace(",", ".")) * 100));

  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-slate-700">Planos, valores e tolerância</h2>
      <p className="text-xs text-slate-500">Nenhum valor é presumido: plano sem valor não pode ser contratado. A taxa de adesão (se existir) é separada da mensalidade.</p>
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
                <Input rotulo="2º aviso (dias de atraso)" value={e.aviso} onChange={(x) => set({ aviso: x.target.value })} />
                <Input rotulo="Suspensão (dias de atraso)" value={e.susp} onChange={(x) => set({ susp: x.target.value })} />
              </div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={e.validada} onChange={(x) => set({ validada: x.target.checked })} /> Tolerância validada comercialmente</label>
              <Input rotulo="Justificativa (auditoria)" value={e.motivo} onChange={(x) => set({ motivo: x.target.value })} />
              <Button
                tamanho="sm"
                disabled={pendente || e.motivo.trim().length < 10}
                onClick={() =>
                  iniciar(async () => {
                    const r = await definirPlanoAction({ codigo: p.codigo as "ANUAL" | "MENSAL", valorCentavos: aCentavos(e.valor), adesaoCentavos: aCentavos(e.adesao), diasAvisoAtraso: Number(e.aviso), diasSuspensao: Number(e.susp), politicaValidada: e.validada, motivo: e.motivo });
                    if (r.sucesso) { mostrar("success", "Plano atualizado (registrado)."); setEdicao((s) => { const n = { ...s }; delete n[p.codigo]; return n; }); onSalvo(); }
                    else mostrar("danger", r.erro ?? "Falha.");
                  })
                }
              >
                Salvar plano
              </Button>
              <p className="text-xs text-slate-400">Atual: {reais(p.valor_centavos)} · 2º aviso com {p.dias_aviso_atraso} dias · suspensão com {p.dias_suspensao} dias · {p.politica_validada ? "validada" : "NÃO validada"}</p>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
