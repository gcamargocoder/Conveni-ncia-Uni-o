"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BadgeCheck, CreditCard, ExternalLink, LifeBuoy, RefreshCw, Shield } from "lucide-react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { useToast } from "@/components/ui/ToastProvider";
import type { PainelAssinatura as Painel } from "@/services/licenca/painel.service";
import {
  atualizarSituacaoPagamentoAction,
  cancelarCheckoutAction,
  contratarPlanoAction,
  marcarNotificacoesLidasAction,
  renovarContratoAction,
  retomarIntegracaoAction,
  solicitarCancelamentoAction,
} from "@/lib/licenca/actions";
import { CONDICOES_CONTRATUAIS, dataBr, reais, ROTULO_ESTADO, ROTULO_SITUACAO_COBRANCA } from "./formatacao";

interface Props {
  painel: Painel;
  ehAdmin: boolean;
  ehPlataforma: boolean;
  /** Para onde o Asaas devolveu o navegador. Só escolhe a MENSAGEM: nunca confirma pagamento nem libera acesso. */
  retornoCheckout?: "sucesso" | "cancelado" | "expirado" | null;
}

export function PainelAssinatura({ painel, ehAdmin, ehPlataforma, retornoCheckout = null }: Props) {
  const router = useRouter();
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [modal, setModal] = useState<null | "renovar" | "cancelar">(null);
  const [aceite, setAceite] = useState(false);
  const [motivo, setMotivo] = useState("");
  const a = painel.assinatura;

  function executar(fn: () => Promise<{ sucesso: boolean; erro?: string }>, ok: string) {
    iniciar(async () => {
      const r = await fn();
      if (r.sucesso) {
        mostrar("success", ok);
        setModal(null);
        setAceite(false);
        setMotivo("");
        router.refresh();
      } else mostrar("danger", r.erro ?? "Não foi possível concluir.");
    });
  }

  const naoLidas = painel.notificacoes.filter((n) => !n.lida);
  const cobrancaAberta = painel.cobrancas.find((c) => c.situacao === "VENCIDA" || c.situacao === "PENDENTE" || c.situacao === "RECUSADA" || c.situacao === "ESTORNADA");

  return (
    <main className="max-w-4xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Assinatura</h1>
          <p className="text-slate-500 text-sm">Plano, pagamentos e situação do acesso ao sistema</p>
        </div>
        {ehPlataforma && (
          <Link href="/assinatura/plataforma" className="inline-flex items-center gap-1.5 text-sm font-semibold text-brand-700">
            <Shield className="w-4 h-4" /> Administração da plataforma
          </Link>
        )}
      </header>

      {!painel.licenciamentoAtivo && (
        <Alert variante="info" titulo="Modo de implantação">
          O controle de licenciamento ainda não está ativado neste ambiente: nenhum acesso é bloqueado. As informações abaixo mostram como a assinatura funcionará.
        </Alert>
      )}
      {!ehAdmin && <Alert variante="info">Somente administradores da loja podem contratar, renovar ou cancelar. Você pode acompanhar a situação e pagar as cobranças.</Alert>}

      {retornoCheckout === "sucesso" && !painel.assinatura && (
        <Alert variante="info" titulo="Pagamento em confirmação" data-testid="retorno-checkout">
          Recebemos o seu retorno do ambiente de pagamento. Isto ainda NÃO confirma o pagamento: a assinatura e a primeira mensalidade são confirmadas pelo Asaas, o que pode levar alguns minutos. Atualize esta tela em instantes.
        </Alert>
      )}
      {retornoCheckout === "cancelado" && (
        <Alert variante="warning" titulo="Contratação cancelada" data-testid="retorno-checkout">Você saiu do pagamento sem concluir. Nada foi contratado nem cobrado.</Alert>
      )}
      {retornoCheckout === "expirado" && (
        <Alert variante="warning" titulo="Pagamento expirado" data-testid="retorno-checkout">O tempo do pagamento acabou. Nada foi contratado nem cobrado; escolha o plano para começar de novo.</Alert>
      )}
      {painel.checkout && !a && (
        <Card className="flex flex-col gap-3" data-testid="checkout-em-andamento">
          <h2 className="text-sm font-semibold text-slate-700">Contratação em andamento</h2>
          {painel.checkout.status === "PAGO" ? (
            <p className="text-sm text-slate-700">O Asaas informou o pagamento do checkout. Estamos aguardando a criação da assinatura e a confirmação da primeira mensalidade. Seu acesso não muda até lá.</p>
          ) : painel.checkout.status === "ABERTO" && painel.checkout.link ? (
            <>
              <p className="text-sm text-slate-700">Você iniciou a contratação e ainda não concluiu o pagamento. O link vale até {new Date(painel.checkout.expiraEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" })}.</p>
              <div className="flex flex-wrap gap-2">
                <a href={painel.checkout.link} className="inline-flex"><Button tamanho="md" type="button"><CreditCard className="w-4 h-4" /> Continuar para o pagamento <ExternalLink className="w-3.5 h-3.5" /></Button></a>
                {ehAdmin && <Button variante="secondary" tamanho="md" disabled={pendente} onClick={() => executar(cancelarCheckoutAction, "Contratação cancelada. Nada foi cobrado.")}>Cancelar contratação</Button>}
              </div>
            </>
          ) : (
            <p className="text-sm text-slate-700">Não foi possível confirmar o início do pagamento com o Asaas. Para evitar cobrança em duplicidade, aguarde até uma hora ou fale com o suporte.</p>
          )}
        </Card>
      )}

      {a ? (
        <>
          <Card className="flex flex-col gap-4" data-testid="cartao-situacao">
            <div className="flex flex-wrap items-center gap-3">
              <span className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold ring-1 ring-inset ${ROTULO_ESTADO[a.estado]?.classe ?? ""}`}>{ROTULO_ESTADO[a.estado]?.texto ?? a.estado}</span>
              {a.liberadoManualmente && <span className="text-xs text-slate-500">liberação temporária pela administração</span>}
            </div>
            <p className="text-slate-800" data-testid="mensagem-situacao">{a.mensagem}</p>
            {a.diasAtraso !== null && a.fimTolerancia && a.estado !== "ENCERRADA" && a.estado !== "CANCELADA" && (
              <div data-testid="prazos-inadimplencia" className="rounded-xl bg-slate-50 p-3 text-sm text-slate-700 flex flex-col gap-1">
                {a.cobrancaRecusada && (
                  <p>
                    <strong>A cobrança automática não foi aprovada.</strong> Isso não cancela o contrato: a parcela segue pendente. Atualize o cartão ou pague pelo link da fatura.
                  </p>
                )}
                <p>Fim da tolerância de 7 dias: <strong>{dataBr(a.fimTolerancia)}</strong></p>
                {a.cortesiaAte && <p>Prazo adicional de cortesia até: <strong>{dataBr(a.cortesiaAte)}</strong></p>}
                <p>{a.acesso === "LIBERADO" ? "Suspensão prevista para" : "Suspenso desde"}: <strong>{dataBr(a.suspensaoEm)}</strong></p>
              </div>
            )}
            {a.cancelamentoSolicitado && (
              <Alert variante="info">
                {a.cancelamentoEfetivoEm ? `Cancelamento confirmado: o acesso segue até ${dataBr(a.cancelamentoEfetivoEm)}.` : "Pedido de cancelamento recebido e em análise. O acesso continua normal."}
              </Alert>
            )}
            {a.integracaoPendente && (
              <Alert variante="warning" titulo="Cobrança ainda não gerada">
                O cadastro da cobrança no banco não foi concluído. Nada foi cobrado.{" "}
                {ehAdmin && (
                  <button className="underline font-semibold" disabled={pendente} onClick={() => executar(retomarIntegracaoAction, "Cobrança gerada.")}>
                    Tentar novamente
                  </button>
                )}
              </Alert>
            )}
            <div className="flex flex-wrap gap-2">
              {cobrancaAberta?.faturaUrl && (
                <a href={cobrancaAberta.faturaUrl} target="_blank" rel="noopener noreferrer" className="inline-flex">
                  <Button tamanho="md" type="button">
                    <CreditCard className="w-4 h-4" /> {a.estado === "SUSPENSA" || a.avisoNivel > 0 ? "Pagar e regularizar" : "Pagar mensalidade"} <ExternalLink className="w-3.5 h-3.5" />
                  </Button>
                </a>
              )}
              <Button variante="secondary" tamanho="md" disabled={pendente} onClick={() => executar(atualizarSituacaoPagamentoAction, "Situação atualizada.")}>
                <RefreshCw className="w-4 h-4" /> Já paguei — atualizar situação
              </Button>
              {a.podeRenovar && ehAdmin && (
                <Button variante="secondary" tamanho="md" onClick={() => setModal("renovar")}>
                  <BadgeCheck className="w-4 h-4" /> Renovar por mais 12 meses
                </Button>
              )}
            </div>
            {a.avisoRenovacao && a.diasParaFim !== null && (
              <Alert variante="warning" titulo="Seu contrato anual está terminando">
                Faltam {a.diasParaFim} dia(s) para o fim do contrato ({dataBr(a.fim)}). A renovação não é automática: renove para continuar usando o sistema.
              </Alert>
            )}
          </Card>

          <section aria-label="Resumo do contrato" className="grid grid-cols-2 lg:grid-cols-3 gap-3">
            <Fato rotulo="Plano" valor={a.planoNome} />
            <Fato rotulo="Valor" valor={`${reais(a.valorMensalCentavos)} / mês`} />
            <Fato rotulo="Próximo vencimento" valor={dataBr(a.proximoVencimento)} />
            <Fato rotulo="Início" valor={dataBr(a.inicio)} />
            <Fato rotulo="Término" valor={a.fim ? dataBr(a.fim) : "Recorrência contínua (até cancelar)"} />
            {a.recorrente && <Fato rotulo="Prazo mínimo (12 meses)" valor={`até ${dataBr(a.prazoMinimoAte)}`} />}
            <Fato
              rotulo="Mensalidades"
              valor={a.parcelasPrevistas ? `${a.parcelasPagas} de ${a.parcelasPrevistas} pagas` : `${a.parcelasPagas} paga(s)`}
              extra={a.parcelasPrevistas ? <Progresso pagas={a.parcelasPagas} total={a.parcelasPrevistas} /> : null}
            />
            {a.parcelasPendentes !== null && <Fato rotulo="Mensalidades pendentes" valor={String(a.parcelasPendentes)} />}
            {a.ciclo > 1 && <Fato rotulo="Contrato" valor={`Renovação nº ${a.ciclo - 1}`} />}
          </section>

          <Card semPadding className="overflow-hidden">
            <h2 className="px-5 pt-4 pb-2 text-sm font-semibold text-slate-700">Histórico de pagamentos</h2>
            {painel.cobrancas.length === 0 ? (
              <p className="px-5 pb-5 text-sm text-slate-500">Nenhuma cobrança registrada ainda.</p>
            ) : (
              <>
                <ul className="sm:hidden divide-y divide-slate-100">
                  {painel.cobrancas.map((c) => (
                    <li key={c.id} className="px-5 py-3 flex items-center justify-between gap-3 text-sm">
                      <div>
                        <p className="font-medium text-slate-900">Parcela {c.numero}</p>
                        <p className="text-slate-500">Vence em {dataBr(c.vencimento)}</p>
                      </div>
                      <div className="text-right">
                        <p className="font-semibold tabular-nums">{reais(c.valorCentavos)}</p>
                        <p className={`text-xs font-semibold ${ROTULO_SITUACAO_COBRANCA[c.situacao].classe}`}>{ROTULO_SITUACAO_COBRANCA[c.situacao].texto}</p>
                      </div>
                    </li>
                  ))}
                </ul>
                <table className="hidden sm:table w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-slate-500 border-y border-slate-100">
                      <th className="px-5 py-2">Parcela</th>
                      <th className="py-2">Vencimento</th>
                      <th className="py-2 text-right">Valor</th>
                      <th className="py-2 pl-4">Situação</th>
                      <th className="py-2 pr-5 text-right">Fatura</th>
                    </tr>
                  </thead>
                  <tbody>
                    {painel.cobrancas.map((c) => (
                      <tr key={c.id} className="border-b border-slate-50">
                        <td className="px-5 py-2">{c.contrato > 1 ? `${c.numero} (renovação ${c.contrato - 1})` : c.numero}</td>
                        <td className="py-2">{dataBr(c.vencimento)}</td>
                        <td className="py-2 text-right tabular-nums">{reais(c.valorCentavos)}</td>
                        <td className={`py-2 pl-4 font-semibold ${ROTULO_SITUACAO_COBRANCA[c.situacao].classe}`}>{ROTULO_SITUACAO_COBRANCA[c.situacao].texto}</td>
                        <td className="py-2 pr-5 text-right">
                          {c.faturaUrl && c.situacao !== "PAGA" ? (
                            <a className="text-brand-700 font-semibold" href={c.faturaUrl} target="_blank" rel="noopener noreferrer">
                              Abrir
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </Card>

          {ehAdmin && !a.cancelamentoSolicitado && !["CANCELADA", "ENCERRADA"].includes(a.estado) && (
            <div data-testid="area-cancelamento">
              {a.podeCancelar ? (
                <Button variante="ghost" tamanho="sm" onClick={() => setModal("cancelar")}>
                  {a.recorrente ? "Cancelar recorrência" : "Cancelar assinatura"}
                </Button>
              ) : (
                <p className="text-sm text-slate-500">
                  O prazo mínimo de 12 meses vai até {dataBr(a.prazoMinimoAte)}. O cancelamento da recorrência fica disponível a partir dessa data.
                </p>
              )}
            </div>
          )}
        </>
      ) : (
        !painel.checkout && <Contratar painel={painel} ehAdmin={ehAdmin} />
      )}

      {painel.notificacoes.length > 0 && (
        <Card className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-slate-700">Avisos {naoLidas.length > 0 && <span className="ml-1 text-xs text-brand-700">({naoLidas.length} novo(s))</span>}</h2>
            {naoLidas.length > 0 && (
              <button className="text-xs font-semibold text-brand-700" onClick={() => executar(() => marcarNotificacoesLidasAction(naoLidas.map((n) => n.id)), "Avisos marcados como lidos.")}>
                Marcar como lidos
              </button>
            )}
          </div>
          <ul className="flex flex-col gap-2">
            {painel.notificacoes.slice(0, 10).map((n) => (
              <li key={n.id} className={`rounded-xl border px-3 py-2 text-sm ${n.lida ? "border-slate-100 text-slate-500" : n.severidade === "CRITICA" ? "border-danger-600/30 bg-danger-50" : n.severidade === "AVISO" ? "border-warning-600/30 bg-warning-50" : "border-slate-200"}`}>
                <p className="font-semibold text-slate-900">{n.titulo}</p>
                <p>{n.mensagem}</p>
                <p className="text-xs text-slate-400 mt-1">{dataBr(n.em.slice(0, 10))} · aviso dentro do sistema{n.email === "NAO_CONFIGURADO" ? " (e-mail ainda não configurado)" : ""}</p>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card>
        <details>
          <summary className="cursor-pointer text-sm font-semibold text-slate-700">Condições contratuais</summary>
          <ul className="mt-3 flex flex-col gap-2 text-sm text-slate-600 list-disc pl-5">
            {CONDICOES_CONTRATUAIS.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </details>
      </Card>

      <p className="text-sm text-slate-500 flex items-center gap-1.5">
        <LifeBuoy className="w-4 h-4" /> Dúvidas sobre cobrança? <Link href="/suporte" className="font-semibold text-brand-700">Suporte e contato</Link>
      </p>

      <Modal
        aberto={modal === "renovar"}
        titulo="Renovar por mais 12 meses"
        onFechar={() => setModal(null)}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" onClick={() => setModal(null)}>Voltar</Button>
            <Button tamanho="sm" disabled={!aceite || pendente} onClick={() => executar(() => renovarContratoAction(aceite), "Renovação registrada.")}>Confirmar renovação</Button>
          </>
        }
      >
        <p className="text-sm text-slate-600 mb-3">Um novo contrato de 12 mensalidades começa quando o atual terminar. Você pode pagar a primeira mensalidade logo depois de confirmar.</p>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={aceite} onChange={(e) => setAceite(e.target.checked)} className="mt-1" />
          <span>Aceito renovar por mais 12 meses nas condições contratuais acima.</span>
        </label>
      </Modal>

      <Modal
        aberto={modal === "cancelar"}
        titulo="Cancelar assinatura"
        onFechar={() => setModal(null)}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" onClick={() => setModal(null)}>Manter assinatura</Button>
            <Button variante="danger" tamanho="sm" disabled={motivo.trim().length < 3 || pendente} onClick={() => executar(() => solicitarCancelamentoAction(motivo), "Pedido registrado.")}>Cancelar assinatura</Button>
          </>
        }
      >
        <p className="text-sm text-slate-600 mb-3">
          {a?.tipo === "ANUAL" ? "Por ser um contrato anual fechado, o pedido é registrado e analisado conforme as condições contratuais. O acesso continua normal enquanto isso." : "As cobranças futuras serão interrompidas. Contratos, parcelas, pagamentos e histórico são preservados, e o acesso segue até o fim do período já pago."}
        </p>
        <Input rotulo="Motivo do cancelamento" value={motivo} onChange={(e) => setMotivo(e.target.value)} maxLength={300} />
      </Modal>
    </main>
  );
}

function Fato({ rotulo, valor, extra }: { rotulo: string; valor: string; extra?: React.ReactNode }) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
      <p className="text-xs font-medium uppercase tracking-wide text-slate-400">{rotulo}</p>
      <p className="mt-1 font-semibold text-slate-900 break-words">{valor}</p>
      {extra}
    </div>
  );
}

function Progresso({ pagas, total }: { pagas: number; total: number }) {
  return (
    <div className="mt-2 h-1.5 rounded-full bg-slate-100" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={pagas} aria-label="Mensalidades pagas">
      <div className="h-full rounded-full bg-brand-600" style={{ width: `${Math.min((pagas / total) * 100, 100)}%` }} />
    </div>
  );
}

function Contratar({ painel, ehAdmin }: { painel: Painel; ehAdmin: boolean }) {
  const router = useRouter();
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [plano, setPlano] = useState<"ANUAL" | "MENSAL" | null>(null);
  const [nome, setNome] = useState(painel.organizacao?.nome ?? "");
  const [documento, setDocumento] = useState("");
  const [email, setEmail] = useState("");
  const [aceite, setAceite] = useState(false);

  function enviar() {
    if (!plano) return;
    iniciar(async () => {
      const r = await contratarPlanoAction({ planoCodigo: plano, nome, documento, email: email || undefined, aceiteCondicoes: aceite });
      if (!r.sucesso || !r.checkoutUrl) return mostrar("danger", r.erro ?? "Não foi possível iniciar a contratação.");
      // Vai para o Checkout HOSPEDADO do Asaas: o cartão é digitado lá, nunca aqui.
      if (!r.checkoutUrl.startsWith("https://")) return mostrar("danger", "Link de pagamento inválido.");
      window.location.assign(r.checkoutUrl);
    });
  }

  return (
    <Card className="flex flex-col gap-4">
      <h2 className="text-sm font-semibold text-slate-700">Escolha seu plano</h2>
      <div className="grid gap-3 sm:grid-cols-2">
        {painel.planos.map((p) => (
          <button
            key={p.codigo}
            type="button"
            disabled={!p.disponivel || !ehAdmin}
            aria-pressed={plano === p.codigo}
            onClick={() => setPlano(p.codigo)}
            className={`text-left rounded-2xl border p-4 transition-colors disabled:opacity-60 ${plano === p.codigo ? "border-brand-700 ring-2 ring-brand-200 bg-sky-50" : "border-slate-200 bg-white hover:border-brand-600"}`}
          >
            <p className="font-semibold text-slate-900">{p.nome}</p>
            <p className="text-sm text-slate-500">{p.descricao}</p>
            <p className="mt-2 text-lg font-bold tabular-nums">{p.valorCentavos === null ? "Valor a definir" : `${reais(p.valorCentavos)} / mês`}</p>
            {p.valorCentavos === null && <p className="text-xs text-warning-700">Indisponível até o valor ser definido. Fale com o suporte.</p>}
          </button>
        ))}
      </div>
      {plano && ehAdmin && (
        <div className="flex flex-col gap-3">
          <Input rotulo="Nome ou razão social" value={nome} onChange={(e) => setNome(e.target.value)} />
          <Input rotulo="CPF ou CNPJ" value={documento} onChange={(e) => setDocumento(e.target.value)} inputMode="numeric" />
          <Input rotulo="E-mail para cobrança (opcional)" type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={aceite} onChange={(e) => setAceite(e.target.checked)} className="mt-1" />
            <span>Li e aceito as condições contratuais (abaixo, em “Condições contratuais”).</span>
          </label>
          <Button disabled={!aceite || pendente || nome.trim().length < 2 || documento.replace(/\D/g, "").length < 11} carregando={pendente} onClick={enviar}>
            Ir para o pagamento seguro (Asaas)
          </Button>
          <p className="text-xs text-slate-500">Você será levado ao ambiente de pagamento do Asaas, onde digita os dados do cartão. Nós não vemos nem guardamos o número do cartão.</p>
        </div>
      )}
    </Card>
  );
}
