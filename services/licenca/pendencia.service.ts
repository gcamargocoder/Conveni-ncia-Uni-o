import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { registrarAuditoria } from "../plataforma/auditoria.service";
import { LicencaErro } from "./erro";
import { logLicenca } from "@/lib/licenca/log";

/**
 * PENDÊNCIAS DE CONCILIAÇÃO: ocorrências do Checkout que envolvem (ou podem envolver) dinheiro real e que o sistema NÃO resolve sozinho
 * nem pode descartar: pagamento de um Checkout antigo quando já existe contrato vigente, assinatura fora da janela de vínculo, valor ou
 * ciclo diferentes do contratado, CHECKOUT_PAID sem contrato depois do prazo de espera...
 *
 * Regras:
 *  - O sistema só REGISTRA e acompanha. Nada aqui estorna, cancela, cobra, cria contrato ou libera acesso: a decisão (e qualquer
 *    movimentação de dinheiro, feita fora do sistema) é do administrador da PLATAFORMA, com decisão e justificativa.
 *  - Idempotente: a mesma ocorrência (evento repetido, reprocessamento) tem a mesma `chave` e nunca gera duas pendências.
 *  - Encerrar exige decisão, justificativa (mín. 10 caracteres), responsável e data (também CHECK no banco). O histórico é só de acréscimo.
 */

export type TipoPendencia =
  | "ASSINATURA_COM_CONTRATO_VIGENTE"
  | "ASSINATURA_FORA_DA_JANELA"
  | "ASSINATURA_DIVERGENTE"
  | "CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA"
  | "CHECKOUT_PAGO_SEM_CONTRATO";
export type SituacaoPendencia = "ABERTA" | "EM_ANALISE" | "RESOLVIDA" | "DESCARTADA_COM_JUSTIFICATIVA";
export type DecisaoPendencia = "MANTER_CONTRATO_VIGENTE" | "APROVEITAR_COMO_CONTRATACAO" | "SEM_ACAO_NECESSARIA" | "TRATADA_FORA_DO_SISTEMA";

export const TIPOS_PENDENCIA: TipoPendencia[] = ["ASSINATURA_COM_CONTRATO_VIGENTE", "ASSINATURA_FORA_DA_JANELA", "ASSINATURA_DIVERGENTE", "CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA", "CHECKOUT_PAGO_SEM_CONTRATO"];
export const DECISOES_PENDENCIA: DecisaoPendencia[] = ["MANTER_CONTRATO_VIGENTE", "APROVEITAR_COMO_CONTRATACAO", "SEM_ACAO_NECESSARIA", "TRATADA_FORA_DO_SISTEMA"];
/** Situações em que a pendência ainda precisa de tratamento. */
export const SITUACOES_ABERTAS: SituacaoPendencia[] = ["ABERTA", "EM_ANALISE"];
/** Tipos em que pode existir pagamento real SEM contrato: enquanto abertas, impedem uma nova contratação (cobrança em duplicidade). */
export const TIPOS_QUE_BLOQUEIAM_CONTRATACAO: TipoPendencia[] = ["CHECKOUT_PAGO_SEM_CONTRATO", "CHECKOUT_PAGO_INTENCAO_SUBSTITUIDA"];

type Cliente = Prisma.TransactionClient | typeof prisma;

export interface EntradaPendencia {
  chave: string;
  tipo: TipoPendencia;
  organizacaoId?: string | null;
  intencaoId?: string | null;
  asaasCheckoutId?: string | null;
  checkoutSession?: string | null;
  asaasSubscriptionId?: string | null;
  asaasPaymentId?: string | null;
  asaasEventId?: string | null;
  eventoTipo?: string | null;
  valorCentavos?: number | null;
  motivo: string;
  /** Só valores simples e não sensíveis (ids do Asaas, contagens, datas). Nunca dados de cartão ou documento. */
  detalhes?: Prisma.InputJsonValue;
  ocorridaEm?: Date | null;
}

/** Cria a pendência (ou reconhece a que já existe, pela chave). O histórico "aberta automaticamente" só nasce com a pendência. */
export async function registrarPendencia(c: Cliente, e: EntradaPendencia): Promise<{ id: string; criada: boolean }> {
  const r = await c.pendenciaConciliacao.createMany({
    skipDuplicates: true,
    data: [
      {
        chave: e.chave,
        tipo: e.tipo,
        organizacao_id: e.organizacaoId ?? null,
        intencao_id: e.intencaoId ?? null,
        asaas_checkout_id: e.asaasCheckoutId ?? null,
        checkout_session: e.checkoutSession ?? null,
        asaas_subscription_id: e.asaasSubscriptionId ?? null,
        asaas_payment_id: e.asaasPaymentId ?? null,
        asaas_event_id: e.asaasEventId ?? null,
        evento_tipo: e.eventoTipo ?? null,
        valor_centavos: e.valorCentavos && e.valorCentavos > 0 ? e.valorCentavos : null,
        motivo: e.motivo.slice(0, 500),
        detalhes: e.detalhes,
        ocorrida_em: e.ocorridaEm ?? null,
      },
    ],
  });
  const p = await c.pendenciaConciliacao.findUniqueOrThrow({ where: { chave: e.chave }, select: { id: true } });
  if (r.count === 1) {
    logLicenca("warn", "pendencia_conciliacao_aberta", { pendenciaId: p.id, tipo: e.tipo, organizacaoId: e.organizacaoId, intencaoId: e.intencaoId, checkoutId: e.asaasCheckoutId, subscriptionId: e.asaasSubscriptionId, paymentId: e.asaasPaymentId, eventoId: e.asaasEventId, eventoTipo: e.eventoTipo });
    await c.pendenciaConciliacaoHistorico.create({ data: { pendencia_id: p.id, acao: "ABERTA_AUTOMATICAMENTE", para_situacao: "ABERTA", justificativa: e.motivo.slice(0, 500), detalhes: e.detalhes } });
  }
  return { id: p.id, criada: r.count === 1 };
}

/**
 * Associa à pendência a cobrança do Asaas que chegou depois (ex.: PAYMENT_CONFIRMED da assinatura em conflito). Idempotente: a mesma
 * cobrança no mesmo status não repete o registro. O valor só é gravado quando a cobrança está confirmada/recebida.
 */
export async function associarCobrancaAPendencia(c: Cliente, chave: string, p: { id: string; status: string; valorCentavos: number | null; evento: string }): Promise<boolean> {
  const pend = await c.pendenciaConciliacao.findUnique({ where: { chave } });
  if (!pend) return false;
  const marca = `${p.id}:${p.status}`;
  const detalhes = (pend.detalhes && typeof pend.detalhes === "object" && !Array.isArray(pend.detalhes) ? pend.detalhes : {}) as Record<string, Prisma.InputJsonValue>;
  if (detalhes.ultimaCobranca === marca) return false;
  const confirmada = p.status === "CONFIRMED" || p.status === "RECEIVED";
  await c.pendenciaConciliacao.update({
    where: { id: pend.id },
    data: {
      asaas_payment_id: pend.asaas_payment_id ?? p.id,
      ...(confirmada && p.valorCentavos && p.valorCentavos > 0 ? { valor_centavos: p.valorCentavos } : {}),
      detalhes: { ...detalhes, ultimaCobranca: marca },
    },
  });
  await c.pendenciaConciliacaoHistorico.create({ data: { pendencia_id: pend.id, acao: "COBRANCA_ASSOCIADA", detalhes: { cobranca: p.id, statusAsaas: p.status, evento: p.evento } } });
  return true;
}

/** Existe pagamento do Checkout sem tratamento para esta organização? Enquanto existir, nova contratação fica em espera. */
export async function existePendenciaBloqueante(c: Cliente, organizacaoId: string): Promise<boolean> {
  return (await c.pendenciaConciliacao.count({ where: { organizacao_id: organizacaoId, situacao: { in: SITUACOES_ABERTAS }, tipo: { in: TIPOS_QUE_BLOQUEIAM_CONTRATACAO } } })) > 0;
}

/** Há pendência em aberto de qualquer tipo? (a tela do cliente só diz "em análise pelo suporte", sem detalhes) */
export async function existePendenciaAberta(c: Cliente, organizacaoId: string): Promise<boolean> {
  return (await c.pendenciaConciliacao.count({ where: { organizacao_id: organizacaoId, situacao: { in: SITUACOES_ABERTAS } } })) > 0;
}

// ---------------------------------------------------------------------------
// Painel da plataforma (SYSGC)
// ---------------------------------------------------------------------------

export interface LinhaPendencia {
  id: string;
  organizacao: string | null;
  tipo: TipoPendencia;
  situacao: SituacaoPendencia;
  motivo: string;
  valorCentavos: number | null;
  ocorridaEm: string | null;
  criadaEm: string;
  asaasCheckoutId: string | null;
  asaasSubscriptionId: string | null;
  asaasPaymentId: string | null;
  eventoTipo: string | null;
  responsavel: string | null;
  decisao: DecisaoPendencia | null;
  justificativa: string | null;
  resolvidaEm: string | null;
  historico: { id: string; acao: string; deSituacao: string | null; paraSituacao: string | null; responsavel: string | null; justificativa: string | null; em: string }[];
}

export async function listarPendencias(filtro: { situacoes?: SituacaoPendencia[]; limite?: number } = {}): Promise<LinhaPendencia[]> {
  const linhas = await prisma.pendenciaConciliacao.findMany({
    where: filtro.situacoes ? { situacao: { in: filtro.situacoes } } : undefined,
    orderBy: [{ created_at: "desc" }],
    take: Math.min(Math.max(filtro.limite ?? 100, 1), 300),
    include: { organizacao: { select: { nome: true } }, responsavel: { select: { nome: true } }, historico: { orderBy: { created_at: "asc" }, include: { responsavel: { select: { nome: true } } } } },
  });
  return linhas.map((p) => ({
    id: p.id,
    organizacao: p.organizacao?.nome ?? null,
    tipo: p.tipo as TipoPendencia,
    situacao: p.situacao as SituacaoPendencia,
    motivo: p.motivo,
    valorCentavos: p.valor_centavos,
    ocorridaEm: p.ocorrida_em?.toISOString() ?? null,
    criadaEm: p.created_at.toISOString(),
    asaasCheckoutId: p.asaas_checkout_id,
    asaasSubscriptionId: p.asaas_subscription_id,
    asaasPaymentId: p.asaas_payment_id,
    eventoTipo: p.evento_tipo,
    responsavel: p.responsavel?.nome ?? null,
    decisao: (p.decisao as DecisaoPendencia | null) ?? null,
    justificativa: p.justificativa,
    resolvidaEm: p.resolvida_em?.toISOString() ?? null,
    historico: p.historico.map((h) => ({ id: h.id, acao: h.acao, deSituacao: h.de_situacao, paraSituacao: h.para_situacao, responsavel: h.responsavel?.nome ?? null, justificativa: h.justificativa, em: h.created_at.toISOString() })),
  }));
}

/** Inicia a análise (ABERTA → EM_ANALISE) e fixa o responsável. Idempotente para o mesmo responsável. */
export async function iniciarAnalisePendencia(p: { pendenciaId: string; adminId: string }): Promise<{ situacao: SituacaoPendencia }> {
  return prisma.$transaction(async (tx) => {
    const atual = await tx.pendenciaConciliacao.findUnique({ where: { id: p.pendenciaId } });
    if (!atual) throw new LicencaErro("Pendência não encontrada.", "PENDENCIA_INEXISTENTE");
    if (!SITUACOES_ABERTAS.includes(atual.situacao as SituacaoPendencia)) throw new LicencaErro("Esta pendência já foi encerrada.", "PENDENCIA_ENCERRADA");
    if (atual.situacao === "EM_ANALISE") {
      if (atual.responsavel_id === p.adminId) return { situacao: "EM_ANALISE" as const };
      throw new LicencaErro("Esta pendência já está em análise por outro administrador.", "PENDENCIA_EM_ANALISE");
    }
    const r = await tx.pendenciaConciliacao.updateMany({ where: { id: atual.id, situacao: "ABERTA" }, data: { situacao: "EM_ANALISE", responsavel_id: p.adminId } });
    if (r.count !== 1) throw new LicencaErro("A pendência mudou de situação. Atualize a tela.", "PENDENCIA_CONCORRENTE");
    await tx.pendenciaConciliacaoHistorico.create({ data: { pendencia_id: atual.id, acao: "ANALISE_INICIADA", de_situacao: "ABERTA", para_situacao: "EM_ANALISE", responsavel_id: p.adminId } });
    await registrarAuditoria({ evento: "FINANCEIRO_ACAO", administradorId: p.adminId, detalhes: { operacao: "ANALISE_INICIADA", entidade: "PENDENCIA_CONCILIACAO", registroId: atual.id } }, tx);
    return { situacao: "EM_ANALISE" as const };
  });
}

/**
 * Registra a decisão do administrador e encerra a pendência. Só REGISTRA: não estorna, não cancela, não cria contrato, não libera acesso.
 * RESOLVIDA = houve tratamento; DESCARTADA_COM_JUSTIFICATIVA = nada a fazer (e o motivo fica escrito).
 */
export async function registrarDecisaoPendencia(p: {
  pendenciaId: string;
  adminId: string;
  decisao: string;
  justificativa: string;
  situacaoFinal: "RESOLVIDA" | "DESCARTADA_COM_JUSTIFICATIVA";
}): Promise<{ situacao: SituacaoPendencia }> {
  const justificativa = (p.justificativa ?? "").trim();
  if (!DECISOES_PENDENCIA.includes(p.decisao as DecisaoPendencia)) throw new LicencaErro("Escolha uma decisão válida.", "DECISAO_INVALIDA");
  if (p.situacaoFinal !== "RESOLVIDA" && p.situacaoFinal !== "DESCARTADA_COM_JUSTIFICATIVA") throw new LicencaErro("Situação final inválida.", "SITUACAO_INVALIDA");
  if (justificativa.length < 10) throw new LicencaErro("Escreva a justificativa (pelo menos 10 caracteres).", "JUSTIFICATIVA_CURTA");
  if (justificativa.length > 1000) throw new LicencaErro("A justificativa é longa demais (máximo 1000 caracteres).", "JUSTIFICATIVA_LONGA");
  return prisma.$transaction(async (tx) => {
    const atual = await tx.pendenciaConciliacao.findUnique({ where: { id: p.pendenciaId } });
    if (!atual) throw new LicencaErro("Pendência não encontrada.", "PENDENCIA_INEXISTENTE");
    if (!SITUACOES_ABERTAS.includes(atual.situacao as SituacaoPendencia)) throw new LicencaErro("Esta pendência já foi encerrada.", "PENDENCIA_ENCERRADA");
    const r = await tx.pendenciaConciliacao.updateMany({
      where: { id: atual.id, situacao: { in: SITUACOES_ABERTAS } },
      data: { situacao: p.situacaoFinal, decisao: p.decisao, justificativa, responsavel_id: p.adminId, resolvida_em: new Date() },
    });
    if (r.count !== 1) throw new LicencaErro("A pendência mudou de situação. Atualize a tela.", "PENDENCIA_CONCORRENTE");
    await tx.pendenciaConciliacaoHistorico.create({
      data: { pendencia_id: atual.id, acao: "DECISAO_REGISTRADA", de_situacao: atual.situacao, para_situacao: p.situacaoFinal, responsavel_id: p.adminId, justificativa, detalhes: { decisao: p.decisao } },
    });
    await registrarAuditoria({ evento: "FINANCEIRO_ACAO", administradorId: p.adminId, detalhes: { operacao: "DECISAO_REGISTRADA", entidade: "PENDENCIA_CONCILIACAO", registroId: atual.id, decisao: p.decisao, estadoNovo: p.situacaoFinal } }, tx);
    return { situacao: p.situacaoFinal };
  });
}
