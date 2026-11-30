import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { diferencaDias, ehDataIso, somarDiasIso } from "@/lib/licenca/cronograma";
import { dataBR, DIAS_TOLERANCIA } from "@/lib/licenca/politica";
import { avaliarContexto, carregarContextoDaAssinatura, criarNotificacoes, iso, paraDate, persistirAvaliacao, registrarHistorico, travarAssinatura } from "./nucleo";
import { LicencaErro } from "./contratacao.service";
import { conciliarAssinatura } from "./conciliacao.service";
import { criarAsaasApi, type AsaasApi } from "./asaas.client";
import { processarEventoGravado } from "./webhook.service";

/**
 * Operações da PLATAFORMA (proprietário do SaaS). Toda ação manual exige justificativa e deixa rastro em
 * `licenca_historico` (somente acréscimo). Não existe atalho que libere ou suspenda sem registrar. A checagem de
 * QUEM pode chamar (administrador da plataforma) é feita na Server Action, antes de chegar aqui.
 */

const MIN_JUSTIFICATIVA = 10;
const MAX_DIAS_LIBERACAO_MANUAL = 30;

function justificativa(texto: string): string {
  const t = texto.trim();
  if (t.length < MIN_JUSTIFICATIVA) throw new LicencaErro(`Informe a justificativa (mínimo ${MIN_JUSTIFICATIVA} caracteres).`, "JUSTIFICATIVA_OBRIGATORIA");
  return t.slice(0, 500);
}

export async function aplicarOverrideManual(p: {
  assinaturaId: string;
  estado: "SUSPENSA" | "LIBERADA";
  motivo: string;
  ate?: string | null;
  adminId: string;
  agora?: Date;
}): Promise<void> {
  const agora = p.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const motivo = justificativa(p.motivo);
  if (p.estado === "LIBERADA") {
    if (!p.ate || !ehDataIso(p.ate) || p.ate < hoje || diferencaDias(hoje, p.ate) > MAX_DIAS_LIBERACAO_MANUAL) {
      throw new LicencaErro(`A liberação manual precisa de uma data limite entre hoje e ${MAX_DIAS_LIBERACAO_MANUAL} dias.`, "DATA_LIMITE_INVALIDA");
    }
  }
  await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const a = await tx.assinatura.findUnique({ where: { id: p.assinaturaId } });
    if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    await tx.assinatura.update({
      where: { id: a.id },
      data: { override_estado: p.estado, override_motivo: motivo, override_por: p.adminId, override_em: agora, override_ate: p.estado === "LIBERADA" ? paraDate(p.ate!) : null },
    });
    await registrarHistorico(tx, {
      assinaturaId: a.id,
      organizacaoId: a.organizacao_id,
      tipo: "ACAO",
      origem: "ADMIN",
      acao: p.estado === "SUSPENSA" ? "SUSPENDER_MANUAL" : "LIBERAR_MANUAL",
      usuarioId: p.adminId,
      motivo,
      detalhes: { ate: p.ate ?? null },
    });
    await criarNotificacoes(tx, { assinatura: a }, [
      {
        tipo: p.estado === "SUSPENSA" ? "SUSPENSAO" : "REATIVACAO",
        chave: `manual:${p.estado}:${agora.getTime()}`,
        severidade: p.estado === "SUSPENSA" ? "CRITICA" : "INFO",
        titulo: p.estado === "SUSPENSA" ? "Acesso suspenso pela administração" : "Acesso liberado pela administração",
        mensagem: p.estado === "SUSPENSA" ? "Fale com o suporte para regularizar." : `Acesso liberado temporariamente até ${p.ate}. Regularize sua assinatura.`,
      },
    ]);
  });
  await persistirAvaliacao(p.assinaturaId, "ADMIN", agora);
}

export async function removerOverrideManual(p: { assinaturaId: string; motivo: string; adminId: string; agora?: Date }): Promise<void> {
  const motivo = justificativa(p.motivo);
  await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const a = await tx.assinatura.findUnique({ where: { id: p.assinaturaId } });
    if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    if (!a.override_estado) throw new LicencaErro("Não há ação manual ativa.", "SEM_OVERRIDE");
    await tx.assinatura.update({ where: { id: a.id }, data: { override_estado: null, override_motivo: null, override_por: null, override_em: null, override_ate: null } });
    await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "ADMIN", acao: "REMOVER_ACAO_MANUAL", usuarioId: p.adminId, motivo, detalhes: { era: a.override_estado } });
  });
  await persistirAvaliacao(p.assinaturaId, "ADMIN", p.agora);
}

// ---------------------------------------------------------------------------
// Prazo adicional de cortesia
// ---------------------------------------------------------------------------

/**
 * Salvaguarda TÉCNICA (não comercial) contra erro de digitação: uma única concessão aceita de 1 a 365 dias. Não há limite
 * comercial nem de concessões sucessivas; o limite por concessão só evita datas absurdas por engano.
 */
export const MAX_DIAS_CORTESIA_POR_CONCESSAO = 365;

const DEVE_PAGAR = ["PENDENTE", "RECUSADA", "ESTORNADA"];

/**
 * Concede dias adicionais de cortesia sobre uma cobrança VENCIDA e ainda não paga (durante a tolerância ou depois da
 * suspensão). A concessão NÃO quita, NÃO altera vencimento, valor, parcelas, contrato nem a recorrência do Asaas: só grava
 * uma linha imutável em `licenca_cortesias` (+ auditoria). A nova data-limite parte do maior entre a data-limite
 * efetiva atual e HOJE — assim uma cortesia dada após a suspensão realmente restabelece o acesso pelos dias concedidos.
 */
export async function concederCortesia(p: {
  assinaturaId: string;
  cobrancaId?: string;
  dias: number;
  justificativa: string;
  adminId: string;
  agora?: Date;
}) {
  const agora = p.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const motivo = justificativa(p.justificativa);
  if (!Number.isInteger(p.dias) || p.dias < 1 || p.dias > MAX_DIAS_CORTESIA_POR_CONCESSAO) {
    throw new LicencaErro(`Informe a quantidade de dias adicionais (1 a ${MAX_DIAS_CORTESIA_POR_CONCESSAO}).`, "DIAS_INVALIDOS");
  }
  const resultado = await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const ctx = await carregarContextoDaAssinatura(tx, p.assinaturaId);
    if (!ctx) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    const av = avaliarContexto(ctx, agora);
    const cobrancaId = p.cobrancaId ?? av.resultado?.cobrancaEmAbertoId ?? null;
    const cob = cobrancaId ? ctx.cobrancas.find((c) => c.id === cobrancaId) : undefined;
    if (!cob) throw new LicencaErro("Não há parcela pendente para conceder cortesia.", "SEM_PARCELA_PENDENTE");
    if (!DEVE_PAGAR.includes(cob.status)) throw new LicencaErro("A parcela já está paga ou cancelada: não há dívida para conceder cortesia.", "SEM_DIVIDA");
    const venc = iso(cob.vencimento);
    if (venc > hoje) throw new LicencaErro("A parcela ainda não venceu: a cortesia só vale para parcela vencida e não paga.", "PARCELA_NAO_VENCIDA");

    const fimTolerancia = somarDiasIso(venc, DIAS_TOLERANCIA);
    const anteriores = ctx.cortesias.filter((c) => c.cobranca_id === cob.id).map((c) => iso(c.limite_resultante));
    const limiteAtual = anteriores.reduce((m, d) => (d > m ? d : m), fimTolerancia);
    const base = limiteAtual > hoje ? limiteAtual : hoje;
    const limiteResultante = somarDiasIso(base, p.dias);

    const c = await tx.licencaCortesia.create({
      data: {
        assinatura_id: ctx.assinatura.id,
        cobranca_id: cob.id,
        dias: p.dias,
        justificativa: motivo,
        concedida_por: p.adminId,
        vencimento_original: paraDate(venc),
        fim_tolerancia: paraDate(fimTolerancia),
        limite_anterior: paraDate(limiteAtual),
        limite_resultante: paraDate(limiteResultante),
      },
    });
    await registrarHistorico(tx, {
      assinaturaId: ctx.assinatura.id,
      organizacaoId: ctx.assinatura.organizacao_id,
      tipo: "ACAO",
      origem: "ADMIN",
      acao: "CORTESIA_CONCEDIDA",
      usuarioId: p.adminId,
      motivo,
      detalhes: { cortesiaId: c.id, cobrancaId: cob.id, parcela: cob.numero_parcela, dias: p.dias, vencimento: venc, fimTolerancia, limiteAnterior: limiteAtual, limiteResultante, suspensaoEfetivaEm: somarDiasIso(limiteResultante, 1) },
    });
    await criarNotificacoes(tx, ctx, [
      {
        tipo: "CORTESIA",
        chave: `cortesia:${c.id}`,
        severidade: "INFO",
        titulo: "Prazo adicional de cortesia concedido",
        mensagem: `A parcela ${cob.numero_parcela} (vencimento ${dataBR(venc)}) continua pendente. Concedemos um prazo adicional de cortesia: o acesso fica liberado até ${dataBR(limiteResultante)} e pode ser suspenso a partir de ${dataBR(somarDiasIso(limiteResultante, 1))} se o pagamento não for confirmado. A cortesia não quita a parcela.`,
      },
    ]);
    return { cortesiaId: c.id, cobrancaId: cob.id, limiteAnterior: limiteAtual, limiteResultante, suspensaoEfetivaEm: somarDiasIso(limiteResultante, 1) };
  });
  // Recalcula o estado já com a cortesia (reativa se estava suspensa; NÃO marca nada como pago).
  await persistirAvaliacao(p.assinaturaId, "ADMIN", agora);
  return resultado;
}

export async function definirPlano(p: {
  codigo: "ANUAL" | "MENSAL";
  valorCentavos: number | null;
  adesaoCentavos?: number | null;
  politicaValidada?: boolean;
  adminId: string;
  motivo: string;
}): Promise<void> {
  const motivo = justificativa(p.motivo);
  if (p.valorCentavos !== null && (!Number.isInteger(p.valorCentavos) || p.valorCentavos <= 0)) throw new LicencaErro("Valor inválido.", "VALOR_INVALIDO");
  if (p.adesaoCentavos != null && (!Number.isInteger(p.adesaoCentavos) || p.adesaoCentavos < 0)) throw new LicencaErro("Taxa de adesão inválida.", "ADESAO_INVALIDA");
  const antes = await prisma.plano.findUnique({ where: { codigo: p.codigo } });
  if (!antes) throw new LicencaErro("Plano inexistente.", "PLANO_INEXISTENTE");
  await prisma.$transaction(async (tx) => {
    await tx.plano.update({
      where: { codigo: p.codigo },
      data: {
        valor_centavos: p.valorCentavos,
        adesao_centavos: p.adesaoCentavos === undefined ? antes.adesao_centavos : p.adesaoCentavos,
        politica_validada: p.politicaValidada ?? antes.politica_validada,
      },
    });
    await registrarHistorico(tx, {
      tipo: "ACAO",
      origem: "ADMIN",
      acao: "PLANO_ALTERADO",
      usuarioId: p.adminId,
      motivo,
      detalhes: { plano: p.codigo, antes: { valor: antes.valor_centavos, adesao: antes.adesao_centavos }, depois: { valor: p.valorCentavos } },
    });
  });
}

export async function conciliarPorAdmin(p: { assinaturaId: string; adminId: string; api?: AsaasApi }) {
  const r = await conciliarAssinatura(p.assinaturaId, p.api ?? criarAsaasApi());
  const a = await prisma.assinatura.findUnique({ where: { id: p.assinaturaId }, select: { organizacao_id: true } });
  await registrarHistorico(prisma, {
    assinaturaId: p.assinaturaId,
    organizacaoId: a?.organizacao_id,
    tipo: "ACAO",
    origem: "ADMIN",
    acao: "CONCILIAR",
    usuarioId: p.adminId,
    motivo: r.ok ? `Conciliação concluída (${r.aplicados} cobrança(s) atualizada(s))` : `Conciliação não concluída: ${r.erro}`,
  });
  return r;
}

export async function reprocessarEvento(p: { eventoId: string; adminId: string }) {
  const antes = await prisma.eventoAsaas.findUnique({ where: { id: p.eventoId } });
  if (!antes) throw new LicencaErro("Evento não encontrado.", "EVENTO_INEXISTENTE");
  if (antes.status === "PROCESSADO") throw new LicencaErro("O evento já foi processado.", "JA_PROCESSADO");
  const status = await processarEventoGravado(p.eventoId);
  await registrarHistorico(prisma, { tipo: "ACAO", origem: "ADMIN", acao: "REPROCESSAR_EVENTO", usuarioId: p.adminId, motivo: `Evento ${antes.asaas_event_id} (${antes.tipo}) → ${status}` });
  return status;
}

// ---------------------------------------------------------------------------
// Leituras da área administrativa (todas as organizações) e do painel do cliente (uma organização)
// ---------------------------------------------------------------------------

export interface LinhaAssinaturaPlataforma {
  assinaturaId: string;
  organizacao: string;
  plano: string;
  estado: string;
  acesso: string;
  proximoVencimento: string | null;
  parcelasPagas: number;
  parcelasPrevistas: number | null;
  ciclo: number | null;
  fimContrato: string | null;
  override: string | null;
  cancelamentoSolicitado: boolean;
  /** Tipo do pedido e multa calculada (informativa: a SYSGC a trata MANUALMENTE; o sistema nunca a cobra). */
  cancelamentoTipo: string | null;
  cancelamentoMultaCentavos: number;
  integracaoPendente: boolean;
  /**
   * Limite de cobranças do Plano A no Asaas (maxPayments = 12): CONFIRMADO/CORRIGIDO só depois de reconsultar o Asaas; NAO_CONFIRMADO exige
   * atenção. Confirmar o limite NÃO prova que o Asaas não gerará a 13ª cobrança (ver SANDBOX_ASAAS.md). null = não se aplica (Plano B).
   */
  limiteAsaas: null | { status: string; esperado: number | null; valor: number | null; verificadoEm: string | null; motivo: string | null };
  /** Recorrência interrompida no Asaas ainda não regularizada (prazo de 7 dias corridos), ou null. */
  recorrenciaInterrompida: null | { inicio: string; ultimoDia: string; suspensaoEm: string; vencida: boolean };
  /** Parcela vencida e não paga (inadimplência), com os quatro marcos de data; null se não há atraso. */
  inadimplencia: Inadimplencia | null;
}

export interface CortesiaLinha {
  id: string;
  dias: number;
  justificativa: string;
  concedidaPor: string;
  concedidaPorNome: string;
  em: string;
  limiteAnterior: string;
  limiteResultante: string;
}

export interface Inadimplencia {
  cobrancaId: string;
  parcela: number;
  valorCentavos: number;
  /** 1. Vencimento original. */
  vencimento: string;
  /** Cartão/cobrança automática recusada (falha de pagamento — o contrato segue vigente). */
  recusada: boolean;
  diasAtraso: number;
  diasTolerancia: number;
  /** 2. Último dia dos 7 dias de tolerância. */
  fimTolerancia: string;
  /** 3. Último dia liberado por cortesia (null se não há). */
  cortesiaAte: string | null;
  /** 4. Data efetiva de suspensão (vencimento+8, ou o dia seguinte ao fim da cortesia). */
  suspensaoEfetivaEm: string;
  suspensa: boolean;
  cortesias: CortesiaLinha[];
}

export async function listarAssinaturasPlataforma(agora: Date = new Date()): Promise<LinhaAssinaturaPlataforma[]> {
  const assinaturas = await prisma.assinatura.findMany({ orderBy: { created_at: "desc" }, take: 500, include: { organizacao: true } });
  const linhas: LinhaAssinaturaPlataforma[] = [];
  for (const a of assinaturas) {
    const ctx = await carregarContextoDaAssinatura(prisma, a.id);
    if (!ctx) continue;
    const av = avaliarContexto(ctx, agora);
    const r = av.resultado;
    let inadimplencia: Inadimplencia | null = null;
    const cob = r?.cobrancaEmAbertoId ? ctx.cobrancas.find((c) => c.id === r.cobrancaEmAbertoId) : undefined;
    if (r && cob && r.diasAtraso !== null && r.fimTolerancia && r.estado !== "ENCERRADA") {
      const ids = ctx.cortesias.filter((c) => c.cobranca_id === cob.id);
      // Quem concede é SEMPRE um administrador da plataforma (tabela própria); o painel não lê usuários das conveniências.
      const nomes = new Map((await prisma.administradorPlataforma.findMany({ where: { id: { in: [...new Set(ids.map((c) => c.concedida_por))] } }, select: { id: true, nome: true } })).map((u) => [u.id, u.nome]));
      inadimplencia = {
        cobrancaId: cob.id,
        parcela: cob.numero_parcela,
        valorCentavos: cob.valor_centavos,
        vencimento: iso(cob.vencimento),
        recusada: cob.status === "RECUSADA",
        diasAtraso: r.diasAtraso,
        diasTolerancia: DIAS_TOLERANCIA,
        fimTolerancia: r.fimTolerancia,
        cortesiaAte: r.cortesiaAte,
        suspensaoEfetivaEm: r.suspensaoEm ?? somarDiasIso(r.fimTolerancia, 1),
        suspensa: r.acesso === "SOMENTE_ASSINATURA",
        cortesias: ids.map((c) => ({
          id: c.id,
          dias: c.dias,
          justificativa: c.justificativa,
          concedidaPor: c.concedida_por,
          concedidaPorNome: nomes.get(c.concedida_por) ?? "—",
          em: c.created_at.toISOString(),
          limiteAnterior: iso(c.limite_anterior),
          limiteResultante: iso(c.limite_resultante),
        })),
      };
    }
    linhas.push({
      assinaturaId: a.id,
      organizacao: a.organizacao.nome,
      plano: ctx.plano.codigo,
      estado: r?.estado ?? a.estado,
      acesso: r?.acesso ?? "LIBERADO",
      proximoVencimento: r?.proximoVencimento ?? null,
      parcelasPagas: r?.parcelasPagas ?? 0,
      parcelasPrevistas: r?.parcelasPrevistas ?? null,
      ciclo: av.contrato?.ciclo_numero ?? null,
      fimContrato: av.contrato?.fim ? iso(av.contrato.fim) : null,
      override: a.override_estado,
      cancelamentoSolicitado: Boolean(a.cancelamento_pedido_em),
      cancelamentoTipo: a.cancelamento_tipo,
      cancelamentoMultaCentavos: a.cancelamento_multa_centavos ?? 0,
      integracaoPendente: ctx.contratos.some((c) => c.status !== "CANCELADO" && !c.asaas_subscription_id),
      limiteAsaas: av.contrato && av.contrato.parcelas_previstas !== null && av.contrato.limite_asaas_status !== "NAO_APLICAVEL"
        ? { status: av.contrato.limite_asaas_status, esperado: av.contrato.limite_asaas_esperado, valor: av.contrato.limite_asaas_valor, verificadoEm: av.contrato.limite_asaas_verificado_em?.toISOString() ?? null, motivo: av.contrato.limite_asaas_motivo }
        : null,
      recorrenciaInterrompida: r?.interrupcao ? { inicio: r.interrupcao.inicio, ultimoDia: r.interrupcao.ultimoDia, suspensaoEm: r.interrupcao.suspensaoEm, vencida: r.interrupcao.vencida } : null,
      inadimplencia,
    });
  }
  return linhas;
}

export async function listarNotificacoesPlataforma(limite = 50) {
  const itens = await prisma.licencaNotificacao.findMany({ where: { destino: "PLATAFORMA" }, orderBy: { created_at: "desc" }, take: Math.min(limite, 200), include: { organizacao: { select: { nome: true } } } });
  return itens.map((n) => ({ id: n.id, tipo: n.tipo, severidade: n.severidade, titulo: n.titulo, mensagem: n.mensagem, organizacao: n.organizacao.nome, em: n.created_at.toISOString(), email: n.email_status }));
}

export async function listarEventosAsaas(filtro: { status?: string; limite?: number } = {}) {
  const eventos = await prisma.eventoAsaas.findMany({
    where: filtro.status ? { status: filtro.status } : undefined,
    orderBy: { recebido_em: "desc" },
    take: Math.min(filtro.limite ?? 100, 500),
    select: { id: true, asaas_event_id: true, tipo: true, recurso_id: true, status: true, erro: true, tentativas: true, recebido_em: true, processado_em: true },
  });
  return eventos.map((e) => ({ ...e, recebido_em: e.recebido_em.toISOString(), processado_em: e.processado_em?.toISOString() ?? null }));
}

export async function listarHistoricoPlataforma(limite = 100) {
  const itens = await prisma.licencaHistorico.findMany({ orderBy: { created_at: "desc" }, take: Math.min(limite, 500) });
  return itens.map((h) => ({ id: h.id, assinatura_id: h.assinatura_id, tipo: h.tipo, origem: h.origem, acao: h.acao, de: h.de_estado, para: h.para_estado, motivo: h.motivo, usuario_id: h.usuario_id, em: h.created_at.toISOString() }));
}
