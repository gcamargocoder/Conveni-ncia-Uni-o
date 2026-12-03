"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { BadgeCheck, CreditCard, ExternalLink, LifeBuoy, RefreshCw } from "lucide-react";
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
  marcarNotificacoesLidasAction,
  regularizarRecorrenciaAction,
  retomarIntegracaoAction,
} from "@/lib/licenca/actions";
import { CONDICOES_CONTRATUAIS, dataBr, reais, ROTULO_ESTADO, ROTULO_SITUACAO_COBRANCA } from "./formatacao";
import { ContratosAceitos } from "./ContratosAceitos";
import { FluxoContrato } from "./FluxoContrato";
import { MENSAGEM_CONTRATACAO_FECHADA } from "@/lib/licenca/config";
import { ModalCancelamento } from "./ModalCancelamento";
import { ModalRenovacao } from "./ModalRenovacao";

interface Props {
  painel: Painel;
  ehAdmin: boolean;
  /** Para onde o Asaas devolveu o navegador. Só escolhe a MENSAGEM: nunca confirma pagamento nem libera acesso. */
  retornoCheckout?: "sucesso" | "cancelado" | "expirado" | null;
}

export function PainelAssinatura({ painel, ehAdmin, retornoCheckout = null }: Props) {
  const router = useRouter();
  const { mostrar } = useToast();
  const [pendente, iniciar] = useTransition();
  const [modal, setModal] = useState<null | "renovar" | "cancelar" | "trocar-plano">(null);
  const [motivo, setMotivo] = useState("");
  const a = painel.assinatura;

  /** Checkout hospedado para a NOVA recorrência do MESMO contrato. O navegador só recebe o link; nada é regularizado até o Asaas confirmar a cobrança. */
  const regularizar = () =>
    iniciar(async () => {
      const r = await regularizarRecorrenciaAction();
      if (!r.sucesso || !r.checkoutUrl) return mostrar("danger", r.erro ?? "Não foi possível iniciar a regularização.");
      if (!r.checkoutUrl.startsWith("https://")) return mostrar("danger", "Link de pagamento inválido.");
      window.location.assign(r.checkoutUrl);
    });

  function executar(fn: () => Promise<{ sucesso: boolean; erro?: string }>, ok: string) {
    iniciar(async () => {
      const r = await fn();
      if (r.sucesso) {
        mostrar("success", ok);
        setModal(null);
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
      </header>

      {!painel.licenciamentoAtivo && (
        <Alert variante="info" titulo="Modo de implantação">
          O controle de licenciamento ainda não está ativado neste ambiente: nenhum acesso é bloqueado. Isso não significa que você já esteja contratado nem que algum pagamento tenha sido feito: só existe assinatura depois que a contratação é concluída e o pagamento confirmado.
        </Alert>
      )}
      {!painel.assinatura && painel.adesao && <StatusAdesao adesao={painel.adesao} preCadastro={painel.preCadastro ?? null} />}
      {!painel.assinatura && !painel.checkout && <AvisoModoPagamento asaasConfigurado={painel.asaasConfigurado} ambiente={painel.ambienteAsaas} contratacaoAberta={painel.contratacaoAberta} />}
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
              <p className="text-sm text-slate-800" data-testid="checkout-aberto-mensagem">
                O pagamento ainda não foi concluído. Se o cartão foi recusado, você pode tentar novamente no mesmo Checkout enquanto ele estiver válido.
              </p>
              <p className="text-sm text-slate-600" data-testid="checkout-aberto-detalhes">
                Plano escolhido: {painel.planos.find((p) => p.codigo === painel.checkout!.planoCodigo)?.nome ?? painel.checkout.planoCodigo}. Válido até {new Date(painel.checkout.expiraEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" })} (horário de Brasília).
              </p>
              <div className="flex flex-wrap gap-2">
                <a href={painel.checkout.link} className="inline-flex"><Button tamanho="md" type="button"><CreditCard className="w-4 h-4" /> Continuar para o pagamento <ExternalLink className="w-3.5 h-3.5" /></Button></a>
                {ehAdmin && <Button variante="secondary" tamanho="md" disabled={pendente} onClick={() => setModal("trocar-plano")}>Escolher outro plano</Button>}
                {ehAdmin && <Button variante="ghost" tamanho="md" disabled={pendente} onClick={() => executar(cancelarCheckoutAction, "Contratação cancelada. Nada foi cobrado.")}>Cancelar contratação</Button>}
              </div>
            </>
          ) : painel.checkout.status === "ABERTO" && painel.checkout.expirado ? (
            <>
              <p className="text-sm text-slate-700" data-testid="checkout-expirando">O tempo do pagamento acabou. Estamos encerrando essa tentativa; atualize a tela em instantes para escolher o plano de novo. Nada foi cobrado por este link vencido.</p>
              <div className="flex flex-wrap gap-2">
                <Button variante="secondary" tamanho="md" disabled={pendente} onClick={() => router.refresh()}><RefreshCw className="w-4 h-4" /> Atualizar</Button>
              </div>
            </>
          ) : (
            <p className="text-sm text-slate-700">Não foi possível confirmar o início do pagamento com o Asaas. Para evitar cobrança em duplicidade, aguarde até uma hora ou fale com o suporte.</p>
          )}
        </Card>
      )}

      {!painel.checkout && painel.checkoutExpirado && !a && (
        <Alert variante="warning" titulo="Pagamento expirado" data-testid="checkout-expirado">
          O tempo do pagamento acabou em {new Date(painel.checkoutExpirado.expiraEm).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" })} (horário de Brasília). Se você não chegou a concluir o pagamento, nada foi contratado nem cobrado: escolha o plano para começar de novo.
        </Alert>
      )}

      {painel.pendenciaEmAnalise && (
        <Alert variante="info" titulo="Pagamento em análise" data-testid="pendencia-em-analise">
          Há uma ocorrência no seu pagamento que está em análise pelo nosso suporte. Você não precisa pagar de novo por enquanto, e isso não significa que há uma cobrança em atraso. Se for preciso algo de você, entraremos em contato.
        </Alert>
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
            {a.recorrenciaInterrompida && (
              <div data-testid="recorrencia-interrompida" className="rounded-xl bg-warning-50 p-3 text-sm text-slate-800 flex flex-col gap-1">
                <p>
                  <strong>A cobrança recorrente automática foi interrompida no Asaas</strong> em {dataBr(a.recorrenciaInterrompida.inicio)}. Seu contrato e as parcelas continuam valendo; nada foi cancelado nem quitado.
                </p>
                <p>
                  Prazo para regularizar: até <strong>{dataBr(a.recorrenciaInterrompida.ultimoDia)}</strong> (7 dias corridos). {a.acesso === "LIBERADO" ? "O acesso será suspenso em" : "Acesso suspenso desde"}: <strong>{dataBr(a.recorrenciaInterrompida.suspensaoEm)}</strong>.
                </p>
                <p>Pague a parcela em aberto pelo link da fatura; se não houver fatura ou o cartão foi cancelado, recusado ou expirou, fale com o suporte para reativar a cobrança com um cartão válido.</p>
                {ehAdmin && (
                  <div>
                    <Button variante="primary" tamanho="md" disabled={pendente} onClick={regularizar} data-testid="regularizar-recorrencia">Regularizar com cartão no Asaas</Button>
                    <p className="mt-1 text-xs text-slate-600">Abre a página segura do Asaas para cadastrar o cartão da nova cobrança recorrente do mesmo contrato. Não cria outro contrato nem novas parcelas, e o acesso só volta quando o Asaas confirmar o pagamento.</p>
                  </div>
                )}
              </div>
            )}
            {a.cancelamentoSolicitado && (
              <Alert variante="info" titulo={a.cancelamentoEfetivoEm ? "Cancelamento confirmado" : "Pedido de cancelamento em análise"} data-testid="pedido-cancelamento">
                {a.cancelamentoEfetivoEm
                  ? `O acesso segue até ${dataBr(a.cancelamentoEfetivoEm)}.`
                  : "Recebemos o pedido e a SYSGC vai analisá-lo. Seu acesso e as cobranças das mensalidades continuam normais até a decisão."}
                {a.cancelamento?.tipo === "RESCISAO_ANTECIPADA" && (
                  <span className="block mt-1">
                    Cancelamento antecipado: multa calculada de <strong>{reais(a.cancelamento.multaCentavos)}</strong> (20% do saldo das mensalidades restantes do compromisso inicial). Ela não é cobrada automaticamente: a SYSGC a trata à parte.
                  </span>
                )}
                {a.cancelamento?.tipo === "ARREPENDIMENTO" && <span className="block mt-1">Direito de arrependimento: sem multa.</span>}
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
            <div data-testid="area-cancelamento" className="flex flex-col gap-1">
              {a.podeCancelar && (
                <Button variante="ghost" tamanho="sm" onClick={() => setModal("cancelar")}>
                  {a.rescisaoAntecipada ? "Cancelar antes do fim do compromisso" : a.recorrente ? "Cancelar recorrência" : "Cancelar assinatura"}
                </Button>
              )}
              {a.rescisaoAntecipada ? (
                <p className="text-sm text-slate-500">
                  O compromisso inicial de 12 meses vai até {dataBr(a.prazoMinimoAte)}. Cancelar antes é rescisão antecipada: multa de 20% sobre as mensalidades restantes, mostrada antes de você confirmar e nunca cobrada automaticamente.{a.arrependimentoAte ? ` Você ainda pode exercer o direito de arrependimento (sem multa) até ${dataBr(a.arrependimentoAte)}.` : ""}
                </p>
              ) : a.recorrente ? (
                <p className="text-sm text-slate-500">O compromisso inicial de 12 meses terminou em {dataBr(a.prazoMinimoAte)}: você pode cancelar a recorrência sem multa.</p>
              ) : null}
            </div>
          )}
        </>
      ) : (
        !painel.checkout && !painel.pendenciaEmAnalise && <FluxoContrato painel={painel} ehAdmin={ehAdmin} />
      )}

      {ehAdmin && <ContratosAceitos contratos={painel.contratosAceitos} />}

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

      <ModalRenovacao
        aberto={modal === "renovar"}
        onFechar={() => setModal(null)}
        onRenovado={() => {
          setModal(null);
          router.refresh();
        }}
      />

      <Modal
        aberto={modal === "trocar-plano"}
        titulo="Escolher outro plano"
        onFechar={() => setModal(null)}
        bloqueado={pendente}
        rodape={
          <>
            <Button variante="secondary" tamanho="sm" disabled={pendente} onClick={() => setModal(null)}>Voltar</Button>
            <Button tamanho="sm" disabled={pendente} onClick={() => executar(cancelarCheckoutAction, "Pagamento anterior encerrado. Escolha o novo plano.")} data-testid="confirmar-trocar-plano">Encerrar o pagamento atual e escolher outro plano</Button>
          </>
        }
      >
        <p className="text-sm text-slate-700">
          Para escolher outro plano, vamos primeiro encerrar o pagamento atual junto ao Asaas. Só depois que o encerramento for confirmado você poderá escolher o novo plano. Se o encerramento não puder ser confirmado, nada muda e você pode continuar pelo link atual.
        </p>
        <p className="text-sm text-slate-500 mt-2">Se você já concluiu o pagamento, ele não será cancelado: aguarde a confirmação.</p>
      </Modal>

      <ModalCancelamento
        aberto={modal === "cancelar"}
        recorrente={Boolean(a?.recorrente)}
        onFechar={() => setModal(null)}
        onConcluido={() => {
          setModal(null);
          router.refresh();
        }}
      />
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

const ROTULO_CAMPO: Record<string, string> = { nome: "nome", documento: "CPF/CNPJ", email: "e-mail", telefone: "telefone", cep: "CEP", logradouro: "rua", numero: "número", bairro: "bairro", cidade: "cidade", uf: "estado" };

/** Situação da adesão obrigatória na tela Assinatura: prazo, pré-cadastro e o que falta. Informativo: o servidor decide o bloqueio. */
export function StatusAdesao({ adesao, preCadastro }: { adesao: NonNullable<Painel["adesao"]>; preCadastro: Painel["preCadastro"] | null }) {
  const suspensa = adesao.situacao === "SUSPENSA_FALTA_CONTRATACAO";
  const emConfirmacao = adesao.situacao === "PAGAMENTO_EM_CONFIRMACAO";
  const cortesia = adesao.situacao === "CORTESIA_INICIAL";
  const limite = adesao.prazoAte ? new Date(adesao.prazoAte).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", dateStyle: "short", timeStyle: "short" }) : null;
  return (
    <Alert variante={suspensa ? "danger" : "warning"} titulo={suspensa ? "Acesso suspenso: contratação pendente" : cortesia ? "Prazo de contratação prorrogado pela administração" : emConfirmacao ? "Pagamento em confirmação" : "Contratação obrigatória"} data-testid="status-adesao">
      {suspensa && <p>O prazo para contratar terminou. O PDV e as operações estão suspensos; seus dados estão preservados. Conclua o pré-cadastro e a contratação abaixo para voltar a operar.</p>}
      {emConfirmacao && <p>Seu pagamento foi informado e está sendo confirmado. Nada é suspenso enquanto isso.</p>}
      {!suspensa && !emConfirmacao && limite && (
        <p>
          Você pode usar o sistema normalmente até <strong>{limite}</strong> ({adesao.diasRestantes} {adesao.diasRestantes === 1 ? "dia" : "dias"} restantes
          {adesao.prorrogado ? "; prazo prorrogado" : ""}). Depois disso o acesso operacional é suspenso se a contratação não estiver confirmada.
        </p>
      )}
      <p className="mt-1" data-testid="status-precadastro">
        {preCadastro?.completo ? "Pré-cadastro completo." : `Pré-cadastro pendente${preCadastro && preCadastro.faltando.length ? `: falta ${preCadastro.faltando.map((c) => ROTULO_CAMPO[c] ?? c).join(", ")}.` : "."}`}
      </p>
    </Alert>
  );
}

/**
 * Diz ao cliente, ANTES de contratar, se o pagamento deste ambiente é real. O licenciamento desligado só desliga o BLOQUEIO de acesso:
 * a contratação continua funcionando de verdade sempre que o Asaas está configurado, então a tela não pode sugerir uma simulação.
 */
export function AvisoModoPagamento({ asaasConfigurado, ambiente, contratacaoAberta = true }: { asaasConfigurado: boolean; ambiente: string; contratacaoAberta?: boolean }) {
  if (asaasConfigurado && !contratacaoAberta) {
    return (
      <Alert variante="info" titulo="Contratação ainda não aberta" data-testid="aviso-contratacao-fechada">
        {MENSAGEM_CONTRATACAO_FECHADA} Nada é cobrado e nenhum acesso é alterado.
      </Alert>
    );
  }
  if (!asaasConfigurado) {
    return (
      <Alert variante="warning" titulo="Pagamento ainda não disponível" data-testid="aviso-pagamento-indisponivel">
        A integração de pagamento ainda não está configurada neste ambiente. Você pode ler o contrato, mas não é possível concluir a contratação agora.
      </Alert>
    );
  }
  if (ambiente === "production") {
    return (
      <Alert variante="warning" titulo="Contratação com pagamento real" data-testid="aviso-pagamento-real">
        Ao aceitar o contrato e seguir para o pagamento seguro, você contrata de fato: a primeira mensalidade será cobrada no cartão informado e a recorrência começa. Se só quer conhecer o contrato, leia-o e volte sem aceitar: nada é cobrado antes do aceite e do pagamento.
      </Alert>
    );
  }
  return (
    <Alert variante="info" titulo="Ambiente de testes" data-testid="aviso-pagamento-teste">
      Este ambiente usa o Asaas de testes (Sandbox): nenhum pagamento é real.
    </Alert>
  );
}
