import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { diferencaDias, ehDataIso } from "@/lib/licenca/cronograma";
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

export async function definirPlano(p: {
  codigo: "ANUAL" | "MENSAL";
  valorCentavos: number | null;
  adesaoCentavos?: number | null;
  diasAvisoAtraso?: number;
  diasSuspensao?: number;
  politicaValidada?: boolean;
  adminId: string;
  motivo: string;
}): Promise<void> {
  const motivo = justificativa(p.motivo);
  if (p.valorCentavos !== null && (!Number.isInteger(p.valorCentavos) || p.valorCentavos <= 0)) throw new LicencaErro("Valor inválido.", "VALOR_INVALIDO");
  if (p.adesaoCentavos != null && (!Number.isInteger(p.adesaoCentavos) || p.adesaoCentavos < 0)) throw new LicencaErro("Taxa de adesão inválida.", "ADESAO_INVALIDA");
  const antes = await prisma.plano.findUnique({ where: { codigo: p.codigo } });
  if (!antes) throw new LicencaErro("Plano inexistente.", "PLANO_INEXISTENTE");
  const aviso = p.diasAvisoAtraso ?? antes.dias_aviso_atraso;
  const susp = p.diasSuspensao ?? antes.dias_suspensao;
  if (!Number.isInteger(aviso) || !Number.isInteger(susp) || aviso < 0 || susp <= aviso) throw new LicencaErro("A suspensão precisa vir depois do segundo aviso.", "TOLERANCIA_INVALIDA");

  await prisma.$transaction(async (tx) => {
    await tx.plano.update({
      where: { codigo: p.codigo },
      data: {
        valor_centavos: p.valorCentavos,
        adesao_centavos: p.adesaoCentavos === undefined ? antes.adesao_centavos : p.adesaoCentavos,
        dias_aviso_atraso: aviso,
        dias_suspensao: susp,
        politica_validada: p.politicaValidada ?? antes.politica_validada,
      },
    });
    await registrarHistorico(tx, {
      tipo: "ACAO",
      origem: "ADMIN",
      acao: "PLANO_ALTERADO",
      usuarioId: p.adminId,
      motivo,
      detalhes: { plano: p.codigo, antes: { valor: antes.valor_centavos, adesao: antes.adesao_centavos, aviso: antes.dias_aviso_atraso, suspensao: antes.dias_suspensao }, depois: { valor: p.valorCentavos, aviso, suspensao: susp } },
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
  integracaoPendente: boolean;
}

export async function listarAssinaturasPlataforma(agora: Date = new Date()): Promise<LinhaAssinaturaPlataforma[]> {
  const assinaturas = await prisma.assinatura.findMany({ orderBy: { created_at: "desc" }, take: 500, include: { organizacao: true } });
  const linhas: LinhaAssinaturaPlataforma[] = [];
  for (const a of assinaturas) {
    const ctx = await carregarContextoDaAssinatura(prisma, a.id);
    if (!ctx) continue;
    const av = avaliarContexto(ctx, agora);
    const r = av.resultado;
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
      integracaoPendente: ctx.contratos.some((c) => c.status !== "CANCELADO" && !c.asaas_subscription_id),
    });
  }
  return linhas;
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
