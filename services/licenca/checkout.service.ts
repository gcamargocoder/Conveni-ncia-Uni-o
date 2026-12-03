import { Prisma } from "@prisma/client";
import type { LicencaCheckout } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { configAsaas, contratacaoRealFechada, MENSAGEM_CONTRATACAO_FECHADA } from "@/lib/licenca/config";
import { dadosDoCheckout, MINUTOS_EXPIRACAO_CHECKOUT } from "@/lib/licenca/checkout";
import { rotuloDoPlano } from "@/lib/licenca/contrato";
import { AsaasErro, criarAsaasApi, linkDoCheckoutValido, type AsaasApi } from "./asaas.client";
import { conciliarAssinatura } from "./conciliacao.service";
import { cadastroDoAceite, criarContratoComCobrancas, LicencaErro, planoContratavel, verificarPodeContratar, type EntradaContratacao } from "./contratacao.service";
import { dadosDeCobrancaDoAceite, validarAceiteParaUso, vincularAceiteAoCheckout, vincularAceiteDoCheckoutAoContrato } from "./aceite-uso";
import { garantirLimiteDoContrato } from "./limite-asaas.service";
import { resolverClienteAsaas } from "./cliente-asaas.service";
import { vincularRegularizacao } from "./vinculo-regularizacao.service";
import { criarNotificacoes, iso, paraDate, persistirAvaliacao, registrarHistorico } from "./nucleo";
import { associarCobrancaAPendencia, existePendenciaBloqueante, registrarPendencia } from "./pendencia.service";
import { logLicenca } from "@/lib/licenca/log";

/**
 * Contratação pelo ASAAS CHECKOUT HOSPEDADO (cartão de crédito, cobrança recorrente criada pelo Asaas).
 *
 * Arquitetura (por que assim):
 *  - O cartão é digitado na página do Asaas: nenhum dado de cartão passa pelo nosso servidor nem é guardado.
 *  - O Checkout não tem endpoint de consulta na documentação, e o evento CHECKOUT_PAID NÃO traz o id da assinatura. Por isso a
 *    INTENÇÃO de contratar fica em `licenca_checkouts` (preço, plano e âncora decididos NO SERVIDOR) e o contrato + as cobranças
 *    só nascem quando o Asaas cria a assinatura (SUBSCRIPTION_CREATED ou o 1º evento de cobrança), ligada ao nosso Checkout
 *    pelo `externalReference` (id da intenção) ou pelo campo `checkoutSession` da assinatura. Checkout abandonado, cancelado ou
 *    expirado não deixa contrato, parcela nem dívida: nada foi contratado.
 *  - Criar o Checkout, voltar pela successUrl ou CHECKOUT_PAID NÃO é pagamento: só os eventos/conciliação de COBRANÇA do Asaas
 *    (CONFIRMED/RECEIVED, com o valor esperado) quitam parcela e liberam acesso, como antes.
 *  - Unicidade: índice parcial no banco (uma tentativa em andamento por organização) + trava na criação. Cliques repetidos
 *    devolvem o MESMO link; falha de comunicação com resultado incerto bloqueia nova tentativa até o checkout expirar.
 */

const MARGEM_EXPIRACAO_LOCAL_MS = 60_000; // o Checkout do Asaas expira um pouco depois do nosso prazo: só resolvemos localmente depois dessa folga
const CRIANDO_TRAVADO_MIN = 2; // "CRIANDO" há mais que isso = a requisição morreu no meio: resultado incerto
const JANELA_VINCULO_DIAS = 3; // só assinaturas de intenções recentes viram contrato sozinhas; fora disso viram PENDÊNCIA (nunca são descartadas)
const PAGO_SEM_CONTRATO_MIN_PADRAO = 60; // CHECKOUT_PAID sem assinatura/cobrança por esse tempo vira pendência de conciliação

/** Prazo (minutos) para a assinatura chegar depois do CHECKOUT_PAID. Configurável por LICENCA_PAGO_SEM_CONTRATO_MIN (padrão 60). */
export function minutosPagoSemContrato(): number {
  const v = Number(process.env.LICENCA_PAGO_SEM_CONTRATO_MIN);
  return Number.isFinite(v) && v >= 1 && v <= 10_080 ? Math.floor(v) : PAGO_SEM_CONTRATO_MIN_PADRAO;
}

export const EM_ANDAMENTO = ["CRIANDO", "ABERTO", "INCERTO", "PAGO"] as const;
/** Intenções sem contrato que ainda podem receber uma assinatura do Asaas (a evidência financeira nunca é ignorada por idade). */
const PODE_RECEBER_ASSINATURA = ["CRIANDO", "ABERTO", "INCERTO", "PAGO", "ABANDONADO", "EXPIRADO", "CANCELADO", "PENDENTE_CONCILIACAO"];

const minutos = (n: number) => n * 60_000;

/**
 * O contratante (nome, documento, e-mail) NÃO vem mais da chamada: vem do ACEITE do contrato, que já foi registrado e validado
 * no servidor. Sem `aceiteId` válido nada acontece e o Asaas nunca é chamado.
 */
export type EntradaCheckout = Omit<EntradaContratacao, "nome" | "documento" | "email"> & {
  /** Aceite do contrato (contrato_aceites) registrado antes, no servidor, por quem está contratando. */
  aceiteId: string;
  /** Base pública do sistema (padrão: APP_URL). Usada nas URLs de retorno do Checkout. */
  appUrl?: string;
};
export interface ResultadoCheckout {
  checkoutId: string;
  link: string;
  expiraEm: string;
  reaproveitado: boolean;
}

export function baseDoApp(appUrl?: string): string {
  const bruto = (appUrl ?? process.env.APP_URL ?? "").trim().replace(/\/+$/, "");
  try {
    const u = new URL(bruto);
    if (u.protocol === "https:" || u.protocol === "http:") return bruto;
  } catch {
    /* cai no erro abaixo */
  }
  throw new LicencaErro("O endereço público do sistema (APP_URL) não está configurado. Fale com o suporte.", "APP_URL_AUSENTE");
}

type Cliente = Prisma.TransactionClient | typeof prisma;

/**
 * Intenções que ficaram sem desfecho: "CRIANDO" travada vira INCERTO; ABERTO/INCERTO com o prazo esgotado vira EXPIRADO (sem depender
 * do CHECKOUT_EXPIRED, que pode atrasar ou não chegar; um CHECKOUT_PAID tardio continua sendo tratado). CHECKOUT_PAID sem contrato
 * depois do prazo de espera vira pendência de conciliação (e deixa de ocupar a vaga de "em andamento").
 */
export async function encerrarCheckoutsAbandonados(c: Cliente, organizacaoId: string, agora: Date): Promise<number> {
  const travadas = await c.licencaCheckout.updateMany({
    where: { organizacao_id: organizacaoId, status: "CRIANDO", created_at: { lt: new Date(agora.getTime() - minutos(CRIANDO_TRAVADO_MIN)) } },
    data: { status: "INCERTO", motivo: "a requisição de criação não terminou; resultado incerto" },
  });
  const limite = new Date(agora.getTime() - MARGEM_EXPIRACAO_LOCAL_MS);
  const vencidos = await c.licencaCheckout.findMany({ where: { organizacao_id: organizacaoId, status: { in: ["ABERTO", "INCERTO"] }, expira_em: { lt: limite } }, select: { id: true } });
  let expirados = 0;
  for (const v of vencidos) {
    const r = await c.licencaCheckout.updateMany({ where: { id: v.id, status: { in: ["ABERTO", "INCERTO"] } }, data: { status: "EXPIRADO", motivo: "prazo de pagamento esgotado (expiração local, sem depender do CHECKOUT_EXPIRED)" } });
    if (r.count === 1) {
      expirados++;
      await registrarHistorico(c, { organizacaoId, tipo: "ACAO", origem: "SISTEMA", acao: "CHECKOUT_EXPIRADO_LOCAL", motivo: "O prazo do Checkout acabou sem pagamento: encerrado localmente. Nada foi contratado nem cobrado." });
    }
  }
  const sinalizados = await sinalizarPagosSemContrato(c, organizacaoId, agora);
  return travadas.count + expirados + sinalizados;
}

/**
 * CHECKOUT_PAID sem assinatura/cobrança depois de `minutosPagoSemContrato()`: o sistema NÃO presume pagamento nem contrato. Abre a pendência
 * de conciliação (para o suporte), muda a intenção para PENDENTE_CONCILIACAO (que não ocupa o índice de "em andamento", mas ainda recebe a
 * assinatura se ela chegar) e a nova contratação fica em espera enquanto a pendência estiver aberta. Idempotente.
 */
export async function sinalizarPagosSemContrato(c: Cliente, organizacaoId: string | null, agora: Date): Promise<number> {
  const prazo = minutosPagoSemContrato();
  const limite = new Date(agora.getTime() - minutos(prazo));
  const pagos = await c.licencaCheckout.findMany({
    where: { status: "PAGO", contrato_id: null, ...(organizacaoId ? { organizacao_id: organizacaoId } : {}), OR: [{ ultimo_evento_em: { lt: limite } }, { ultimo_evento_em: null, updated_at: { lt: limite } }] },
  });
  let n = 0;
  for (const p of pagos) {
    // Atômico: a intenção só muda de estado junto com a abertura da pendência (uma falha no meio não pode deixar a intenção fora do
    // "em andamento" sem pendência: ela nunca mais seria sinalizada).
    const feito = await emTransacao(c, async (t) => {
    const r = await t.licencaCheckout.updateMany({ where: { id: p.id, status: "PAGO", contrato_id: null }, data: { status: "PENDENTE_CONCILIACAO", motivo: `CHECKOUT_PAID sem assinatura/cobrança em ${prazo} minutos` } });
    if (r.count !== 1) return false;
    await registrarPendencia(t, {
      chave: `pago-sem-contrato:${p.id}`,
      tipo: "CHECKOUT_PAGO_SEM_CONTRATO",
      organizacaoId: p.organizacao_id,
      intencaoId: p.id,
      asaasCheckoutId: p.asaas_checkout_id,
      checkoutSession: p.asaas_checkout_id,
      eventoTipo: "CHECKOUT_PAID",
      motivo: `O Asaas informou o pagamento do Checkout, mas nenhuma assinatura ou cobrança chegou em ${prazo} minutos. Nada foi presumido: aguarda conferência do suporte.`,
      detalhes: { plano: p.plano_codigo, valorEsperadoCentavos: p.valor_centavos, prazoMinutos: prazo },
      ocorridaEm: p.ultimo_evento_em,
    });
    await registrarHistorico(t, { organizacaoId: p.organizacao_id, tipo: "ACAO", origem: "SISTEMA", acao: "CHECKOUT_PAGO_SEM_CONTRATO", motivo: `CHECKOUT_PAID sem assinatura/cobrança em ${prazo} minutos: pendência de conciliação aberta. Contrato, parcela e acesso não foram alterados.`, detalhes: { intencaoId: p.id } });
    return true;
    });
    if (feito) n++;
  }
  return n;
}

function emTransacao<T>(c: Cliente, f: (t: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return "$transaction" in c ? (c as typeof prisma).$transaction((t) => f(t)) : f(c as Prisma.TransactionClient);
}

export async function iniciarCheckout(e: EntradaCheckout, profundidade = 0): Promise<ResultadoCheckout> {
  // PORTÃO DA CONTRATAÇÃO REAL: antes de qualquer leitura, gravação ou chamada ao Asaas. API injetada (testes/simulador) não passa por ele.
  if (!e.api && contratacaoRealFechada()) throw new LicencaErro(MENSAGEM_CONTRATACAO_FECHADA, "CONTRATACAO_FECHADA");
  const agora = e.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const { plano, valor } = await planoContratavel(e.planoCodigo);
  const api = e.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (!api) throw new LicencaErro("Integração com o Asaas ainda não configurada neste ambiente.", "ASAAS_NAO_CONFIGURADO");
  const base = baseDoApp(e.appUrl);

  // Resolve ANTES, fora da transação, o que ficou sem desfecho (expirados, pagos sem contrato): se a transação abaixo recusar a
  // contratação com um erro, essa resolução não é desfeita junto (o rollback apagaria a pendência recém-aberta).
  await encerrarCheckoutsAbandonados(prisma, e.organizacaoId, agora);
  // Fase 1 (sob trava): validações, limpeza de abandonados e reserva da intenção. A chamada ao Asaas fica FORA da transação.
  const fase = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const org = await verificarPodeContratar(tx, e.organizacaoId, hoje);
    await encerrarCheckoutsAbandonados(tx, org.id, agora);
    // Pagamento do Checkout sem contrato em análise: contratar de novo poderia cobrar em duplicidade.
    if (await existePendenciaBloqueante(tx, org.id)) throw new LicencaErro("Há um pagamento seu em análise pelo suporte. Para evitar cobrança em duplicidade, aguarde o retorno antes de contratar de novo.", "PAGAMENTO_EM_ANALISE");
    const ativa = await tx.licencaCheckout.findFirst({ where: { organizacao_id: org.id, status: { in: [...EM_ANDAMENTO] } } });
    // ACEITE DO CONTRATO: validado aqui, no servidor, ANTES de qualquer chamada ao Asaas (a chamada fica fora desta transação).
    const aceite = await validarAceiteParaUso(tx, {
      aceiteId: e.aceiteId,
      organizacaoId: org.id,
      usuarioId: e.usuarioId,
      finalidade: "CONTRATACAO",
      planoCodigo: plano.codigo as "ANUAL" | "MENSAL",
      valorMensalCentavos: valor,
      ancora: hoje,
      agora,
      reutilizarDoCheckoutId: ativa?.id ?? null,
    });
    // Sem os dados de cobrança do aceite (telefone e endereço) o Asaas recusa o Checkout: nada é inventado, o cliente completa e aceita de novo.
    dadosDeCobrancaDoAceite(aceite);
    if (ativa) {
      if (ativa.status === "ABERTO" && ativa.link && ativa.expira_em > agora && ativa.plano_codigo === plano.codigo) return { tipo: "reaproveitar" as const, intencao: ativa };
      if (ativa.status === "ABERTO" && ativa.expira_em <= agora) throw new LicencaErro("O pagamento anterior acabou de expirar. Aguarde um instante e tente de novo.", "CHECKOUT_EXPIRANDO");
      if (ativa.status === "ABERTO") return { tipo: "trocar" as const, intencao: ativa };
      if (ativa.status === "PAGO") throw new LicencaErro("Seu pagamento está sendo confirmado pelo Asaas. Aguarde alguns minutos e atualize a tela.", "CHECKOUT_PAGO_AGUARDANDO");
      if (ativa.status === "CRIANDO") throw new LicencaErro("Já há uma contratação sendo iniciada. Aguarde alguns instantes.", "CHECKOUT_EM_CRIACAO");
      throw new LicencaErro("Não foi possível confirmar o checkout anterior. Aguarde a expiração dele (até uma hora) para tentar de novo, ou fale com o suporte.", "CHECKOUT_INCERTO");
    }
    await tx.organizacao.update({ where: { id: org.id }, data: { nome: aceite.contratante_nome, documento: aceite.contratante_documento, email_cobranca: aceite.contratante_email, ...cadastroDoAceite(aceite) } });
    const intencao = await tx.licencaCheckout.create({
      data: {
        organizacao_id: org.id,
        plano_codigo: plano.codigo,
        valor_centavos: valor,
        ancora: paraDate(hoje),
        expira_em: new Date(agora.getTime() + minutos(MINUTOS_EXPIRACAO_CHECKOUT)),
        usuario_id: e.usuarioId,
        aceite_em: aceite.aceite_em,
        aceite_ip: aceite.ip ?? e.ip?.slice(0, 64) ?? null,
      },
    });
    // o aceite fica preso a ESTE checkout (uma vez; o banco impede trocar): não serve para outra contratação
    await vincularAceiteAoCheckout(tx, aceite.id, intencao.id);
    return { tipo: "novo" as const, intencao, aceite };
  });

  if (fase.tipo === "reaproveitar") {
    return { checkoutId: fase.intencao.id, link: fase.intencao.link!, expiraEm: fase.intencao.expira_em.toISOString(), reaproveitado: true };
  }
  if (fase.tipo === "trocar") {
    if (profundidade > 0) throw new LicencaErro("Não foi possível trocar o plano agora. Tente novamente.", "CHECKOUT_TROCA");
    // A troca só segue depois de o Asaas CONFIRMAR que a sessão anterior não pode mais gerar cobrança (cancelada, expirada ou inativa).
    // Qualquer outro desfecho interrompe com erro e preserva a intenção anterior: nunca há duas sessões potencialmente pagáveis.
    await cancelarCheckoutAberto(fase.intencao, api, "plano trocado pelo cliente", agora);
    return iniciarCheckout(e, profundidade + 1);
  }

  const intencao = fase.intencao;
  // CLIENTE DO ASAAS: o Checkout com `customerData` cria um cadastro NOVO mesmo com o CPF repetido (comprovado no Sandbox). Antes de criar,
  // consulta o Asaas: reaproveita o cadastro confirmado (`customer`), cria só se não existe nenhum, e INTERROMPE se existe um que não
  // pode ser reaproveitado com segurança. Nada é criado, completado, corrigido ou apagado no Asaas por esta decisão (só leitura).
  let clienteAsaasId: string | null = null;
  try {
    const decisao = await resolverClienteAsaas(api, e.organizacaoId, { documento: fase.aceite.contratante_documento, nome: fase.aceite.contratante_nome });
    if (decisao.tipo === "BLOQUEAR") {
      await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "FALHA", motivo: `cadastro do Asaas não reaproveitável: ${decisao.motivo}`.slice(0, 300) } });
      await registrarHistorico(prisma, { organizacaoId: e.organizacaoId, tipo: "ACAO", origem: "SISTEMA", acao: "CHECKOUT_CLIENTE_BLOQUEADO", motivo: `Checkout não criado: ${decisao.motivo}. Nenhum cadastro foi criado, alterado ou apagado no Asaas.` });
      throw new LicencaErro(decisao.mensagem, "CLIENTE_ASAAS_NAO_REUTILIZAVEL");
    }
    if (decisao.tipo === "REUTILIZAR") clienteAsaasId = decisao.clienteId;
  } catch (err) {
    if (err instanceof LicencaErro) throw err;
    // Não foi possível conferir (rede/limite): o Checkout ainda NÃO foi criado, então é seguro liberar nova tentativa.
    await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "FALHA", motivo: "não foi possível conferir o cadastro do cliente no Asaas" } });
    throw new LicencaErro("Não foi possível conferir seu cadastro no Asaas agora. Tente novamente em instantes.", "ASAAS_INDISPONIVEL");
  }
  const dados = dadosDoCheckout({ intencaoId: intencao.id, planoCodigo: plano.codigo as "ANUAL" | "MENSAL", valorCentavos: valor, ancora: hoje, minutos: MINUTOS_EXPIRACAO_CHECKOUT, base, nome: fase.aceite.contratante_nome, documento: fase.aceite.contratante_documento, email: fase.aceite.contratante_email, endereco: dadosDeCobrancaDoAceite(fase.aceite), clienteAsaasId });
  return enviarCheckout({
    intencao,
    dados,
    api,
    organizacaoId: e.organizacaoId,
    usuarioId: e.usuarioId,
    historico: { acao: "CHECKOUT_CRIADO", motivo: `${rotuloDoPlano(plano.codigo)}: checkout criado no Asaas (âncora ${hoje}, ${valor} centavos/mês). Aceite das condições registrado. Ainda NÃO é pagamento.`, detalhes: { intencaoId: intencao.id, plano: plano.codigo } },
  });
}

/**
 * Cria o Checkout no Asaas para uma intenção JÁ gravada e persiste o id/link. Compartilhado pela contratação e pela regularização:
 * mesmas defesas (link só de domínio do Asaas; recusa HTTP = FALHA; rede/5xx = INCERTO e bloqueia nova tentativa até expirar).
 */
export async function enviarCheckout(p: {
  intencao: LicencaCheckout;
  dados: Parameters<AsaasApi["criarCheckout"]>[0];
  api: AsaasApi;
  organizacaoId: string;
  usuarioId: string | null;
  historico: { acao: string; motivo: string; detalhes: Prisma.InputJsonValue };
}): Promise<ResultadoCheckout> {
  const { intencao, dados, api } = p;
  const e = { organizacaoId: p.organizacaoId, usuarioId: p.usuarioId };
  try {
    const criado = await api.criarCheckout(dados);
    if (!linkDoCheckoutValido(criado.link)) {
      // O checkout existe no Asaas mas o link não é utilizável: nunca vai ao navegador; cancela o checkout e libera nova tentativa.
      await api.cancelarCheckout(criado.id).catch(() => undefined); // melhor esforço: o link inválido nunca vai ao navegador
      await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "FALHA", asaas_checkout_id: criado.id, motivo: "link de checkout inválido devolvido pelo Asaas" } });
      throw new LicencaErro("O Asaas devolveu um link de pagamento inválido. Tente novamente ou fale com o suporte.", "CHECKOUT_LINK_INVALIDO");
    }
    await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "ABERTO", asaas_checkout_id: criado.id, link: criado.link } });
    await registrarHistorico(prisma, { organizacaoId: e.organizacaoId, tipo: "ACAO", origem: "CLIENTE", acao: p.historico.acao, usuarioId: e.usuarioId, motivo: p.historico.motivo, detalhes: p.historico.detalhes });
    return { checkoutId: intencao.id, link: criado.link, expiraEm: intencao.expira_em.toISOString(), reaproveitado: false };
  } catch (err) {
    if (err instanceof LicencaErro) throw err;
    const erro = err instanceof AsaasErro ? err : null;
    // Resposta HTTP de recusa (4xx, inclusive 429): o checkout NÃO foi criado. Timeout, rede ou 5xx: pode ter sido criado → INCERTO.
    const naoCriado = erro !== null && erro.status !== null && erro.status < 500;
    await prisma.licencaCheckout.update({
      where: { id: intencao.id },
      data: { status: naoCriado ? "FALHA" : "INCERTO", motivo: (erro?.message ?? "erro inesperado").slice(0, 300) },
    });
    await registrarHistorico(prisma, { organizacaoId: e.organizacaoId, tipo: "ACAO", origem: "SISTEMA", acao: "CHECKOUT_FALHOU", motivo: `${naoCriado ? "recusado" : "resultado incerto"}: ${(erro?.message ?? "erro inesperado").slice(0, 200)}` });
    if (naoCriado) throw new LicencaErro(erro!.status === 429 ? "O Asaas está limitando as requisições. Tente novamente em instantes." : "O Asaas não aceitou a criação do checkout. Fale com o suporte.", "CHECKOUT_RECUSADO");
    throw new LicencaErro("Não foi possível falar com o Asaas agora. Para não gerar cobrança em duplicidade, aguarde cerca de uma hora ou fale com o suporte antes de tentar de novo.", "ASAAS_INDISPONIVEL");
  }
}

export type DesfechoCancelamento = "CANCELADO" | "EXPIRADO" | "NAO_ATIVO";

async function encerrarIntencao(intencao: LicencaCheckout, status: "CANCELADO" | "EXPIRADO" | "ABANDONADO" | "INCERTO", motivo: string, acao: string, origem: "CLIENTE" | "SISTEMA"): Promise<void> {
  const r = await prisma.licencaCheckout.updateMany({ where: { id: intencao.id, status: { in: ["ABERTO", "INCERTO"] } }, data: { status, motivo: motivo.slice(0, 300) } });
  if (r.count === 1) {
    await registrarHistorico(prisma, { organizacaoId: intencao.organizacao_id, tipo: "ACAO", origem, acao, motivo });
    logLicenca("info", "checkout_encerrado", { intencaoId: intencao.id, checkoutId: intencao.asaas_checkout_id, organizacaoId: intencao.organizacao_id, status, codigo: acao });
  }
}

/**
 * Encerra o Checkout ABERTO no Asaas e SÓ marca a intenção como encerrada quando o resultado é comprovado. Contrato com o Asaas
 * (comprovado no Sandbox em 01/12/2026): 200 com status CANCELED = cancelado; Checkout que não está ativo (já cancelado, expirado ou
 * pago) devolve 400 `invalid_action`; id desconhecido devolve 404; o Checkout não tem consulta (GET).
 *
 *  - já passou do prazo: resolve localmente como EXPIRADO, sem chamar o Asaas;
 *  - 200 CANCELED → CANCELADO; 200 EXPIRED → EXPIRADO;
 *  - 400 invalid_action (não está mais ativo) → sessão não aceita mais pagamento: ABANDONADO (desfecho real vem pelos eventos; se ela
 *    foi paga, o CHECKOUT_PAID/assinatura são tratados normalmente, inclusive como pendência);
 *  - 200 PAID → o cliente pagou: NÃO é cancelamento (intenção PAGO, a conciliação segue) e o erro avisa;
 *  - 200 ACTIVE, 404, 400 de outro tipo ou erro: a intenção CONTINUA como estava e a troca fica indisponível (erro);
 *  - falha de rede, timeout, 429, 5xx ou resposta sem status: INCERTO (bloqueia substituição insegura até expirar).
 */
export async function cancelarCheckoutAberto(intencao: LicencaCheckout, api: AsaasApi, motivo: string, agora: Date = new Date()): Promise<DesfechoCancelamento> {
  if (intencao.expira_em.getTime() < agora.getTime() - MARGEM_EXPIRACAO_LOCAL_MS) {
    await encerrarIntencao(intencao, "EXPIRADO", "prazo de pagamento esgotado (expiração local); cancelamento externo desnecessário", "CHECKOUT_EXPIRADO_LOCAL", "SISTEMA");
    return "EXPIRADO";
  }
  if (!intencao.asaas_checkout_id) throw new LicencaErro("O checkout ainda não foi confirmado pelo Asaas. Aguarde a expiração.", "CHECKOUT_SEM_ID");
  const id = intencao.asaas_checkout_id;
  const naoConfirmado = async (detalhe: string): Promise<never> => {
    await registrarHistorico(prisma, { organizacaoId: intencao.organizacao_id, tipo: "ACAO", origem: "SISTEMA", acao: "CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO", motivo: `O Asaas não confirmou o cancelamento do Checkout (${detalhe}). A contratação anterior foi preservada; nada foi trocado.`, detalhes: { intencaoId: intencao.id } });
    throw new LicencaErro("Não foi possível encerrar o pagamento anterior com segurança. A troca de plano está temporariamente indisponível; tente novamente em alguns minutos ou fale com o suporte.", "CHECKOUT_CANCELAMENTO_NAO_CONFIRMADO");
  };
  let resposta: { status: string | null };
  try {
    resposta = await api.cancelarCheckout(id);
  } catch (e) {
    if (e instanceof AsaasErro && e.status === 400 && e.codigo === "invalid_action") {
      await encerrarIntencao(intencao, "ABANDONADO", "o Checkout não está mais ativo no Asaas (cancelado, expirado ou pago); desfecho aguardado pelos eventos", "CHECKOUT_NAO_ATIVO", "SISTEMA");
      return "NAO_ATIVO";
    }
    if (e instanceof AsaasErro && e.status === 404) return naoConfirmado("não encontrado, HTTP 404");
    if (!(e instanceof AsaasErro) || e.transitorio || e.status === null) {
      await encerrarIntencao(intencao, "INCERTO", "falha de comunicação ao cancelar o Checkout; resultado incerto", "CHECKOUT_CANCELAMENTO_INCERTO", "SISTEMA");
      throw new LicencaErro("Não foi possível falar com o Asaas para encerrar o pagamento anterior. Por segurança a troca de plano fica indisponível até a sessão anterior expirar (até uma hora) ou o suporte conferir.", "CHECKOUT_INCERTO");
    }
    return naoConfirmado(`HTTP ${e.status}`);
  }
  switch (resposta.status) {
    case "CANCELED":
      await encerrarIntencao(intencao, "CANCELADO", motivo, "CHECKOUT_CANCELADO", "CLIENTE");
      return "CANCELADO";
    case "EXPIRED":
      await encerrarIntencao(intencao, "EXPIRADO", "o Asaas informou que o Checkout já expirou", "CHECKOUT_EXPIRADO", "SISTEMA");
      return "EXPIRADO";
    case "PAID":
      await marcarCheckoutPago(intencao, new Date(), "RESPOSTA_CANCELAMENTO");
      throw new LicencaErro("Seu pagamento já foi concluído e está sendo confirmado pelo Asaas. Aguarde alguns minutos e atualize a tela.", "CHECKOUT_PAGO_AGUARDANDO");
    case "ACTIVE":
      return naoConfirmado("o Checkout continua ativo");
    default:
      await encerrarIntencao(intencao, "INCERTO", "resposta do cancelamento sem status reconhecido; resultado incerto", "CHECKOUT_CANCELAMENTO_INCERTO", "SISTEMA");
      throw new LicencaErro("Não foi possível confirmar o encerramento do pagamento anterior. A troca de plano fica indisponível até a sessão expirar ou o suporte conferir.", "CHECKOUT_INCERTO");
  }
}

/**
 * Registra que o Checkout foi PAGO (CHECKOUT_PAID ou resposta PAID do cancelamento). Nunca fere o índice de "em andamento": se a intenção
 * já não ocupava a vaga (cancelada/expirada/abandonada) e existe outra em andamento, o evento vira PENDÊNCIA e a intenção nova não é tocada.
 * O pagamento do Checkout, sozinho, não cria contrato, não quita parcela e não libera acesso.
 */
async function marcarCheckoutPago(intencao: LicencaCheckout, instante: Date, origem: string, eventoId?: string | null): Promise<"PAGO" | "PENDENCIA" | "SEM_MUDANCA"> {
  if (["PAGO", "CONCLUIDO", "PENDENTE_CONCILIACAO"].includes(intencao.status)) return "SEM_MUDANCA";
  const emAndamento = ["CRIANDO", "ABERTO", "INCERTO"].includes(intencao.status);
  const pendencia = async () => {
    const r = await registrarPendencia(prisma, {
      chave: `pago-antigo:${intencao.id}`,
      tipo: "CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA",
      organizacaoId: intencao.organizacao_id,
      intencaoId: intencao.id,
      asaasCheckoutId: intencao.asaas_checkout_id,
      checkoutSession: intencao.asaas_checkout_id,
      asaasEventId: eventoId ?? null,
      eventoTipo: "CHECKOUT_PAID",
      motivo: `Um Checkout antigo (${intencao.status}) foi pago depois de a contratação ter sido substituída por outra. Nada foi alterado na contratação atual; aguarda conferência do suporte.`,
      detalhes: { statusAnterior: intencao.status, plano: intencao.plano_codigo, origem },
      ocorridaEm: instante,
    });
    if (r.criada) await registrarHistorico(prisma, { organizacaoId: intencao.organizacao_id, tipo: "ACAO", origem: "WEBHOOK", acao: "CHECKOUT_PAGO_TARDIO", motivo: `Checkout ${intencao.status} foi pago depois de substituído: pendência de conciliação aberta. A contratação atual não foi alterada.`, detalhes: { intencaoId: intencao.id } });
    return "PENDENCIA" as const;
  };
  if (!emAndamento) {
    const outra = await prisma.licencaCheckout.findFirst({ where: { organizacao_id: intencao.organizacao_id, id: { not: intencao.id }, status: { in: [...EM_ANDAMENTO] } }, select: { id: true } });
    if (outra) return pendencia();
  }
  try {
    const r = await prisma.licencaCheckout.updateMany({ where: { id: intencao.id, status: { in: ["CRIANDO", "ABERTO", "INCERTO", "ABANDONADO", "EXPIRADO", "CANCELADO"] } }, data: { status: "PAGO", ultimo_evento_em: instante } });
    if (r.count !== 1) return "SEM_MUDANCA";
    await registrarHistorico(prisma, { organizacaoId: intencao.organizacao_id, tipo: "ACAO", origem: "WEBHOOK", acao: "CHECKOUT_PAGO", motivo: `${origem}: checkout ${intencao.status} → PAGO (ainda sem confirmação de cobrança)` });
    return "PAGO";
  } catch (e) {
    // outra intenção ocupou a vaga entre a consulta e a gravação (índice parcial): o evento não se perde nem derruba o processamento
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return pendencia();
    throw e;
  }
}

/** O cliente desiste da contratação em andamento (o checkout é cancelado no Asaas; nada foi contratado nem cobrado). */
export async function cancelarCheckoutDoCliente(p: { organizacaoId: string; api?: AsaasApi; agora?: Date }): Promise<void> {
  const api = p.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (!api) throw new LicencaErro("Integração com o Asaas ainda não configurada neste ambiente.", "ASAAS_NAO_CONFIGURADO");
  await encerrarCheckoutsAbandonados(prisma, p.organizacaoId, p.agora ?? new Date());
  const intencao = await prisma.licencaCheckout.findFirst({ where: { organizacao_id: p.organizacaoId, status: "ABERTO" } });
  if (!intencao) throw new LicencaErro("Não há contratação em andamento para cancelar.", "SEM_CHECKOUT");
  await cancelarCheckoutAberto(intencao, api, "cancelado pelo cliente", p.agora ?? new Date());
}

// ---------------------------------------------------------------------------
// Eventos do Asaas
// ---------------------------------------------------------------------------

export interface ResultadoCheckoutEvento {
  status: "PROCESSADO" | "IGNORADO" | "ERRO";
  detalhe: string | null;
  assinaturaId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const txt = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

export async function tratarEventoDeCheckout(
  evento: { id?: string; event: string; checkout?: { id?: unknown; link?: unknown; externalReference?: unknown } },
  instante: Date,
  opcoes: { api?: AsaasApi } = {}
): Promise<ResultadoCheckoutEvento> {
  const ck = evento.checkout;
  const checkoutId = txt(ck?.id);
  const ref = txt(ck?.externalReference);
  if (!checkoutId) return { status: "ERRO", detalhe: "evento de checkout sem id" };
  const intencao =
    (await prisma.licencaCheckout.findUnique({ where: { asaas_checkout_id: checkoutId } })) ??
    (ref && UUID.test(ref) ? await prisma.licencaCheckout.findUnique({ where: { id: ref } }) : null);
  if (!intencao) return { status: "IGNORADO", detalhe: "checkout que não é nosso" };

  const dados: Prisma.LicencaCheckoutUpdateInput = {};
  if (!intencao.asaas_checkout_id) dados.asaas_checkout_id = checkoutId; // checkout cuja resposta de criação se perdeu (INCERTO)
  if (!intencao.link && linkDoCheckoutValido(ck?.link)) dados.link = ck?.link as string;
  if (!intencao.ultimo_evento_em || instante > intencao.ultimo_evento_em) dados.ultimo_evento_em = instante;
  const status = intencao.status;
  const aberto = ["CRIANDO", "ABERTO", "INCERTO"];
  const descartado = [...aberto, "ABANDONADO", "EXPIRADO", "CANCELADO"];

  switch (evento.event) {
    case "CHECKOUT_CREATED":
      if (["CRIANDO", "INCERTO"].includes(status)) dados.status = "ABERTO";
      break;
    case "CHECKOUT_PAID": {
      // O pagamento do checkout adianta a contratação, mas NÃO quita parcela (isso é evento de cobrança) e nunca é desfeito por evento atrasado.
      // De uma intenção que não ocupa mais a vaga (substituída) com outra em andamento, vira pendência e NÃO toca na intenção nova.
      if (descartado.includes(status)) {
        const r = await marcarCheckoutPago(intencao, instante, evento.event, evento.id ?? null);
        if (r === "PENDENCIA") {
          await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: dados });
          return { status: "PROCESSADO", detalhe: "checkout antigo pago: pendência de conciliação criada" };
        }
        if (r === "PAGO") {
          await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: dados });
          return { status: "PROCESSADO", detalhe: "checkout → PAGO" };
        }
      }
      break;
    }
    case "CHECKOUT_CANCELED":
      if (descartado.includes(status) && status !== "ABANDONADO") dados.status = "CANCELADO";
      break;
    case "CHECKOUT_EXPIRED":
      if ([...aberto, "ABANDONADO"].includes(status)) dados.status = "EXPIRADO";
      break;
    default:
      return { status: "IGNORADO", detalhe: "evento de checkout sem efeito" };
  }
  await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: dados });
  if (dados.status && dados.status !== status) {
    await registrarHistorico(prisma, {
      organizacaoId: intencao.organizacao_id,
      tipo: "ACAO",
      origem: "WEBHOOK",
      acao: `CHECKOUT_${String(dados.status)}`,
      motivo: `${evento.event}: checkout ${status} → ${String(dados.status)}${dados.status === "PAGO" ? " (ainda sem confirmação de cobrança)" : ""}`,
    });
  }
  // Se a assinatura já foi vista antes do CHECKOUT_PAID (fora de ordem), o contrato já existe ou será criado pelo vínculo.
  return { status: "PROCESSADO", detalhe: dados.status ? `checkout → ${String(dados.status)}` : "sem mudança" };
}

export interface AssinaturaDoEvento {
  id: string;
  customer?: string | null;
  value?: number | null;
  cycle?: string | null;
  externalReference?: string | null;
}

/** Cobrança que acompanha a assinatura (PAYMENT_*): quando a assinatura vira pendência, a cobrança é associada a ela. */
export interface CobrancaDoEvento {
  id: string;
  status: string;
  valorCentavos: number | null;
  evento: string;
}

/**
 * Liga uma assinatura criada pelo Asaas à intenção de checkout e cria o contrato + as cobranças internas. Idempotente.
 * NAO_NOSSA = não pertence a nenhuma intenção nossa (nenhuma chamada ao Asaas é feita se não há intenção pendente).
 * PENDENCIA = a assinatura é comprovadamente de um Checkout NOSSO (checkoutSession/referência), mas NÃO pode virar contrato sozinha
 * (já existe contrato vigente, valor ou ciclo divergentes, ou a intenção é antiga demais): fica uma pendência de conciliação, nunca um descarte.
 */
export async function vincularAssinaturaDoCheckout(
  sub: AssinaturaDoEvento,
  opcoes: { api?: AsaasApi; agora?: Date; cobranca?: CobrancaDoEvento; eventoId?: string | null; eventoTipo?: string | null } = {}
): Promise<{ resultado: "VINCULADA" | "JA_VINCULADA" | "NAO_NOSSA" | "ERRO" | "PENDENCIA"; detalhe: string; assinaturaId?: string }> {
  const agora = opcoes.agora ?? new Date();
  if (await prisma.contrato.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true } })) return { resultado: "JA_VINCULADA", detalhe: "assinatura já vinculada" };
  // Assinatura que já foi do contrato (substituída por uma regularização): nunca é ligada de novo.
  if (await prisma.contratoAssinaturaAsaas.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true } })) return { resultado: "JA_VINCULADA", detalhe: "assinatura já registrada no histórico do contrato" };

  // Sem corte por idade: uma assinatura de Checkout nosso NUNCA é ignorada só porque a intenção é antiga (a decisão fica abaixo).
  if (!(await haCheckoutPendente(agora))) return { resultado: "NAO_NOSSA", detalhe: "nenhuma contratação por checkout em andamento" };
  const achar = (where: Prisma.LicencaCheckoutWhereInput) => prisma.licencaCheckout.findFirst({ where: { contrato_id: null, status: { in: PODE_RECEBER_ASSINATURA }, ...where } });

  let intencao = sub.externalReference && UUID.test(sub.externalReference) ? await achar({ id: sub.externalReference }) : null;
  let valor = sub.value ?? null;
  let cliente = sub.customer ?? null;
  let ciclo = sub.cycle ?? null;
  if (!intencao) {
    // O payload não traz a ligação: pergunta ao Asaas (campo `checkoutSession` da assinatura). Falha de comunicação ⇒ ERRO (o evento pode ser reprocessado).
    const api = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
    if (!api) return { resultado: "ERRO", detalhe: "não foi possível identificar a que contratação a assinatura pertence (Asaas não configurado)" };
    try {
      const det = await api.obterAssinatura(sub.id);
      const porSessao = det.checkoutSession ? await achar({ asaas_checkout_id: det.checkoutSession }) : null;
      const porRef = det.externalReference && UUID.test(det.externalReference) ? await achar({ id: det.externalReference }) : null;
      intencao = porSessao ?? porRef ?? null;
      // Sem `checkoutSession` (nem referência nossa) NÃO existe vínculo seguro: nada é associado por CPF, valor ou horário. O evento fica em
      // ERRO (pendente), é reprocessado pela rotina e a conciliação pela API tenta de novo — nunca vira "não é nossa" por engano.
      if (!intencao && !det.checkoutSession && !porRef) {
        return { resultado: "ERRO", detalhe: "assinatura sem checkoutSession: vínculo com a contratação pendente (conciliação posterior pela API; nada foi associado por CPF, valor ou horário)" };
      }
      valor = valor ?? det.value ?? null;
      cliente = cliente ?? det.customer ?? null;
      ciclo = ciclo ?? det.cycle ?? null;
    } catch (e) {
      return { resultado: "ERRO", detalhe: e instanceof AsaasErro ? `não foi possível consultar a assinatura no Asaas: ${e.message}` : "falha ao consultar a assinatura no Asaas" };
    }
    if (!intencao) return { resultado: "NAO_NOSSA", detalhe: "assinatura de outro checkout" };
  }

  const ocorrencia = { asaasEventId: opcoes.eventoId ?? null, eventoTipo: opcoes.eventoTipo ?? null, ocorridaEm: agora };
  const comCobranca = async (chave: string) => {
    if (opcoes.cobranca) await associarCobrancaAPendencia(prisma, chave, opcoes.cobranca);
  };
  // Intenção antiga demais para virar contrato sozinha (a âncora e o cronograma seriam de uma data muito anterior): pendência, nunca descarte.
  if (agora.getTime() - intencao.created_at.getTime() > JANELA_VINCULO_DIAS * 86_400_000) {
    const chave = `sub-fora-janela:${sub.id}`;
    const r = await registrarPendencia(prisma, { chave, tipo: "ASSINATURA_FORA_DA_JANELA", organizacaoId: intencao.organizacao_id, intencaoId: intencao.id, asaasCheckoutId: intencao.asaas_checkout_id, checkoutSession: intencao.asaas_checkout_id, asaasSubscriptionId: sub.id, ...ocorrencia, motivo: `Assinatura de um Checkout nosso (${intencao.status}) chegou mais de ${JANELA_VINCULO_DIAS} dias depois da intenção: não foi transformada em contrato automaticamente. Aguarda decisão do suporte.`, detalhes: { plano: intencao.plano_codigo, statusIntencao: intencao.status, valorEsperadoCentavos: intencao.valor_centavos } });
    if (r.criada) await registrarHistorico(prisma, { organizacaoId: intencao.organizacao_id, tipo: "ACAO", origem: "WEBHOOK", acao: "ASSINATURA_FORA_DA_JANELA", motivo: `A assinatura ${sub.id.slice(0, 12)}… do Checkout ${intencao.status} chegou depois da janela de ${JANELA_VINCULO_DIAS} dias: pendência de conciliação aberta, nenhum contrato criado.`, detalhes: { intencaoId: intencao.id } });
    await comCobranca(chave);
    return { resultado: "PENDENCIA", detalhe: "assinatura fora da janela de vínculo: pendência de conciliação" };
  }

  // Valor e ciclo precisam bater com o que o SERVIDOR decidiu: nada de assinatura "parecida" cria contrato.
  if (valor === null) {
    const api = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
    try {
      const det = api ? await api.obterAssinatura(sub.id) : null;
      valor = det?.value ?? null;
      ciclo = ciclo ?? det?.cycle ?? null;
    } catch {
      /* cai no erro abaixo */
    }
    if (valor === null) return { resultado: "ERRO", detalhe: "não foi possível confirmar o valor da assinatura" };
  }
  const centavos = Math.round(valor * 100);
  if (centavos !== intencao.valor_centavos || (ciclo !== null && ciclo !== "MONTHLY")) {
    const chave = `sub-divergente:${sub.id}`;
    const r = await registrarPendencia(prisma, { chave, tipo: "ASSINATURA_DIVERGENTE", organizacaoId: intencao.organizacao_id, intencaoId: intencao.id, asaasCheckoutId: intencao.asaas_checkout_id, checkoutSession: intencao.asaas_checkout_id, asaasSubscriptionId: sub.id, ...ocorrencia, motivo: `A assinatura tem valor/ciclo diferente do contratado (${centavos} × ${intencao.valor_centavos} centavos, ciclo ${ciclo ?? "?"}). Nenhum contrato foi criado. Aguarda decisão do suporte.`, detalhes: { valorAsaasCentavos: centavos, valorEsperadoCentavos: intencao.valor_centavos, ciclo: ciclo ?? null } });
    if (r.criada) {
      await registrarHistorico(prisma, {
        organizacaoId: intencao.organizacao_id,
        tipo: "ACAO",
        origem: "WEBHOOK",
        acao: "ASSINATURA_DIVERGENTE",
        motivo: `A assinatura ${sub.id.slice(0, 12)}… tem valor/ciclo diferente do contratado (${centavos} × ${intencao.valor_centavos} centavos, ciclo ${ciclo ?? "?"}). Nenhum contrato foi criado: pendência de conciliação aberta.`,
      });
    }
    await comCobranca(chave);
    return { resultado: "PENDENCIA", detalhe: `valor ou ciclo da assinatura diferente do contratado (${centavos} × ${intencao.valor_centavos} centavos): pendência de conciliação` };
  }

  if (intencao.finalidade === "REGULARIZACAO") {
    const r = await vincularRegularizacao(intencao, { id: sub.id, customer: cliente }, { api: opcoes.api, agora });
    return { resultado: r.resultado === "VINCULADA" ? "VINCULADA" : r.resultado === "JA_VINCULADA" ? "JA_VINCULADA" : "ERRO", detalhe: r.detalhe, assinaturaId: r.assinaturaId };
  }

  const alvo = intencao;
  const criado = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const atual = await tx.licencaCheckout.findUniqueOrThrow({ where: { id: alvo.id } });
    if (atual.contrato_id) return { jaTinha: true as const };
    if (await tx.contrato.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true } })) return { jaTinha: true as const };
    const vigente = await tx.assinatura.findFirst({ where: { organizacao_id: atual.organizacao_id, estado: { notIn: ["CANCELADA", "ENCERRADA"] } } });
    if (vigente) {
      // Já há contrato vigente: nenhum contrato novo, nenhum acesso novo e o pagamento NÃO é descartado: pendência para decisão do suporte.
      const chave = `sub-vigente:${sub.id}`;
      const r = await registrarPendencia(tx, { chave, tipo: "ASSINATURA_COM_CONTRATO_VIGENTE", organizacaoId: atual.organizacao_id, intencaoId: atual.id, asaasCheckoutId: atual.asaas_checkout_id, checkoutSession: atual.asaas_checkout_id, asaasSubscriptionId: sub.id, ...ocorrencia, motivo: "Chegou uma assinatura de outro Checkout nosso, mas a organização já tem contrato vigente. Nenhum contrato novo foi criado e nada foi cobrado ou estornado pelo sistema. Aguarda decisão do suporte.", detalhes: { plano: atual.plano_codigo, statusIntencao: atual.status, valorEsperadoCentavos: atual.valor_centavos } });
      await tx.licencaCheckout.updateMany({ where: { id: atual.id, status: { in: [...EM_ANDAMENTO] } }, data: { status: "PENDENTE_CONCILIACAO", motivo: "assinatura em conflito com contrato vigente; pendência de conciliação" } });
      if (r.criada) await registrarHistorico(tx, { organizacaoId: atual.organizacao_id, tipo: "ACAO", origem: "WEBHOOK", acao: "ASSINATURA_COM_CONTRATO_VIGENTE", motivo: `A assinatura ${sub.id.slice(0, 12)}… do Checkout ${atual.status} chegou com contrato vigente: pendência de conciliação aberta. Contrato, parcela e acesso não foram alterados.`, detalhes: { intencaoId: atual.id } });
      return { conflito: chave };
    }
    const plano = await tx.plano.findUniqueOrThrow({ where: { codigo: atual.plano_codigo } });
    const assinatura = await tx.assinatura.create({ data: { organizacao_id: atual.organizacao_id, plano_id: plano.id, estado: "AGUARDANDO_PAGAMENTO", asaas_customer_id: cliente } });
    const contrato = await criarContratoComCobrancas(tx, {
      assinaturaId: assinatura.id,
      ciclo: 1,
      plano,
      valor: atual.valor_centavos,
      inicio: iso(atual.ancora),
      agora: atual.aceite_em,
      usuarioId: atual.usuario_id,
      ip: atual.aceite_ip,
      subscriptionId: sub.id,
    });
    await tx.licencaCheckout.update({ where: { id: atual.id }, data: { status: "CONCLUIDO", contrato_id: contrato.id, asaas_subscription_id: sub.id, asaas_customer_id: cliente } });
    // histórico das assinaturas do Asaas do contrato (ligada pelo checkoutSession deste Checkout)
    await tx.contratoAssinaturaAsaas.create({ data: { contrato_id: contrato.id, asaas_subscription_id: sub.id, asaas_checkout_id: atual.asaas_checkout_id, asaas_customer_id: cliente, origem: "CONTRATACAO" } });
    // o contrato nasce LIGADO ao aceite que o autorizou (prova e contrato apontam um para o outro)
    await vincularAceiteDoCheckoutAoContrato(tx, atual.id, contrato.id, assinatura.id);
    await registrarHistorico(tx, {
      assinaturaId: assinatura.id,
      organizacaoId: atual.organizacao_id,
      tipo: "ACAO",
      origem: "WEBHOOK",
      acao: "CONTRATAR",
      usuarioId: atual.usuario_id,
      motivo: `Plano ${plano.codigo} contratado pelo Asaas Checkout: âncora e 1º vencimento em ${iso(atual.ancora)}, assinatura ${sub.id.slice(0, 12)}… criada pelo Asaas${atual.status === "PAGO" ? "" : ` (checkout estava ${atual.status})`}. Aceite registrado em ${atual.aceite_em.toISOString()}.`,
    });
    await criarNotificacoes(tx, { assinatura }, [
      {
        tipo: "CONTRATACAO",
        chave: `contratacao:${contrato.id}`,
        severidade: "INFO",
        titulo: "Contratação registrada",
        mensagem: "O Asaas criou sua assinatura. O acesso segue normal; a primeira mensalidade é confirmada pelo Asaas assim que o cartão for aprovado.",
      },
    ]);
    return { jaTinha: false as const, assinaturaId: assinatura.id };
  }).catch((e) => {
    if (e instanceof LicencaErro) return { erro: e.message } as const;
    throw e;
  });

  if ("erro" in criado) return { resultado: "ERRO", detalhe: criado.erro };
  if ("conflito" in criado) {
    await comCobranca(criado.conflito as string);
    return { resultado: "PENDENCIA", detalhe: "contrato vigente já existe: pendência de conciliação criada" };
  }
  if (criado.jaTinha) return { resultado: "JA_VINCULADA", detalhe: "contratação já concluída" };
  // Se esta intenção já estava sinalizada (pagamento sem contrato / pago depois de substituída), o contrato chegou: o suporte vê no histórico.
  for (const chave of [`pago-sem-contrato:${alvo.id}`, `pago-antigo:${alvo.id}`]) {
    const p = await prisma.pendenciaConciliacao.findUnique({ where: { chave }, select: { id: true, situacao: true } });
    if (p) await prisma.pendenciaConciliacaoHistorico.create({ data: { pendencia_id: p.id, acao: "COBRANCA_ASSOCIADA", detalhes: { contratoCriadoDaAssinatura: sub.id.slice(0, 12), observacao: "a assinatura chegou e o contrato foi criado; confira e encerre a pendência" } } });
  }

  // Traz as cobranças geradas pelo Asaas (links, vencimentos reais) e aplica o limite de 12 do Plano A. Falha não é erro.
  const apiConc = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (apiConc) await conciliarAssinatura(criado.assinaturaId, apiConc, agora).catch(() => undefined);
  // Plano A: o Checkout não aceita maxPayments. Confere (e, se preciso, corrige por PUT e reconsulta) o limite de 12 no Asaas.
  // Falha nunca derruba o evento: o contrato fica NAO_CONFIRMADO (visível à plataforma) e a rotina/ conciliação repetem.
  // (se a conciliação acima já verificou, não repete: o intervalo mínimo entre tentativas vale também aqui)
  const contratoCriado = await prisma.contrato.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true, limite_asaas_verificado_em: true } });
  if (contratoCriado && !contratoCriado.limite_asaas_verificado_em) await garantirLimiteDoContrato(contratoCriado.id, { api: apiConc ?? undefined, agora }).catch(() => undefined);
  // O contrato nasceu de ESTA intenção: se a organização tem outra sessão de Checkout ainda aberta (ex.: a antiga foi paga depois de o cliente
  // escolher outro plano), ela é encerrada no Asaas, para não haver duas sessões pagáveis. Melhor esforço: se não for confirmado, um pagamento
  // posterior dela cai na regra de conflito (pendência) e nunca vira um segundo contrato.
  if (apiConc) {
    const outras = await prisma.licencaCheckout.findMany({ where: { organizacao_id: alvo.organizacao_id, id: { not: alvo.id }, status: "ABERTO" } });
    for (const o of outras) await cancelarCheckoutAberto(o, apiConc, "contrato criado por outro Checkout da mesma organização", agora).catch(() => undefined);
  }
  await persistirAvaliacao(criado.assinaturaId, "WEBHOOK", agora);
  return { resultado: "VINCULADA", detalhe: "contrato criado a partir do checkout", assinaturaId: criado.assinaturaId };
}

/** Existe intenção por checkout que ainda pode receber uma assinatura? (evita chamar o Asaas por assinaturas alheias; sem corte por idade) */
export async function haCheckoutPendente(_agora: Date = new Date()): Promise<boolean> {
  return (await prisma.licencaCheckout.count({ where: { contrato_id: null, status: { in: PODE_RECEBER_ASSINATURA } } })) > 0;
}

export async function checkoutEmAndamento(organizacaoId: string, agora: Date = new Date()) {
  await encerrarCheckoutsAbandonados(prisma, organizacaoId, agora);
  return prisma.licencaCheckout.findFirst({ where: { organizacao_id: organizacaoId, status: { in: [...EM_ANDAMENTO] } }, orderBy: { created_at: "desc" } });
}
