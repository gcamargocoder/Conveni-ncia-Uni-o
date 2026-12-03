import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { adesaoObrigatoriaAtiva } from "@/lib/licenca/config";
import { avaliarAdesao, CORTESIA_ADESAO_MAX_DIAS, CORTESIA_ADESAO_MIN_DIAS, prazoDaAdesao, somarDias, type ResultadoAdesao } from "@/lib/licenca/adesao";
import { LicencaErro } from "./erro";
import { registrarHistorico } from "./nucleo";

/**
 * ADESÃO OBRIGATÓRIA (servidor): única fonte de verdade do prazo de cinco dias. Tudo escopado por `organizacao_id`.
 *  - o início é gravado UMA vez (índice único + ON CONFLICT DO NOTHING), na primeira apresentação da exigência com a política ligada;
 *  - logout, login, outro navegador ou outro usuário nunca reiniciam: o prazo é do banco, não do cliente;
 *  - a cortesia só acrescenta (tabela imutável) e nunca apaga o prazo original;
 *  - "contratado" = existe cobrança CONFIRMADA da organização (só o webhook/conciliação confirma; o retorno do navegador não).
 */

type Tx = Prisma.TransactionClient;
type Cliente = Tx | typeof prisma;

export interface SituacaoAdesaoOrg extends ResultadoAdesao {
  organizacaoId: string;
  exigidaEm: Date | null;
  concluidaEm: Date | null;
  cortesiaAte: Date | null;
}

async function ler(c: Cliente, organizacaoId: string) {
  const [adesao, cortesias, confirmada, pago] = await Promise.all([
    c.licencaAdesao.findUnique({ where: { organizacao_id: organizacaoId } }),
    c.licencaAdesaoCortesia.findMany({ where: { organizacao_id: organizacaoId }, select: { limite_resultante: true } }),
    c.cobranca.findFirst({ where: { status: "CONFIRMADA", assinatura: { organizacao_id: organizacaoId } }, select: { id: true } }),
    c.licencaCheckout.findFirst({ where: { organizacao_id: organizacaoId, status: "PAGO" }, select: { id: true } }),
  ]);
  const cortesiaAte = cortesias.reduce<Date | null>((m, x) => (!m || x.limite_resultante.getTime() > m.getTime() ? x.limite_resultante : m), null);
  return { adesao, cortesiaAte, contratado: Boolean(confirmada) || Boolean(adesao?.concluida_em), pagamentoEmConfirmacao: Boolean(pago) };
}

function montar(organizacaoId: string, d: Awaited<ReturnType<typeof ler>>, agora: Date, ativa: boolean): SituacaoAdesaoOrg {
  const r = avaliarAdesao({ ativa, contratado: d.contratado, pagamentoEmConfirmacao: d.pagamentoEmConfirmacao, prazoOriginalAte: d.adesao?.prazo_original_ate ?? null, cortesiaAte: d.cortesiaAte, agora });
  return { ...r, organizacaoId, exigidaEm: d.adesao?.exigida_em ?? null, concluidaEm: d.adesao?.concluida_em ?? null, cortesiaAte: d.cortesiaAte };
}

/** Situação atual SEM efeitos colaterais (painel da plataforma, relatórios). `ativa` padrão = política ligada neste ambiente. */
export async function consultarAdesao(organizacaoId: string, opcoes: { agora?: Date; ativa?: boolean } = {}): Promise<SituacaoAdesaoOrg> {
  const agora = opcoes.agora ?? new Date();
  return montar(organizacaoId, await ler(prisma, organizacaoId), agora, opcoes.ativa ?? adesaoObrigatoriaAtiva());
}

/**
 * Situação para o ACESSO (guarda): grava o início do prazo na primeira apresentação (política ligada, não contratado, sem cortesia
 * vigente) e registra a conclusão quando o primeiro pagamento já está confirmado. Idempotente e seguro sob concorrência.
 */
export async function avaliarAdesaoParaAcesso(organizacaoId: string, opcoes: { agora?: Date; ativa?: boolean } = {}): Promise<SituacaoAdesaoOrg> {
  const agora = opcoes.agora ?? new Date();
  const ativa = opcoes.ativa ?? adesaoObrigatoriaAtiva();
  let d = await ler(prisma, organizacaoId);
  let s = montar(organizacaoId, d, agora, ativa);

  if (ativa && s.situacao === "CONTRATADA" && d.adesao && !d.adesao.concluida_em) {
    const n = await prisma.licencaAdesao.updateMany({ where: { id: d.adesao.id, concluida_em: null }, data: { concluida_em: agora } });
    if (n.count > 0) await registrarHistorico(prisma, { organizacaoId, tipo: "ACAO", origem: "SISTEMA", acao: "ADESAO_CONCLUIDA", motivo: "Primeiro pagamento confirmado: a exigência de contratar foi cumprida.", detalhes: { exigidaEm: d.adesao.exigida_em.toISOString() } });
    return montar(organizacaoId, await ler(prisma, organizacaoId), agora, ativa);
  }
  if (s.deveIniciar) {
    const fim = prazoDaAdesao(agora);
    const criadas = await prisma.$executeRaw`INSERT INTO "licenca_adesoes" ("organizacao_id", "exigida_em", "prazo_original_ate") VALUES (${organizacaoId}::uuid, ${agora}, ${fim}) ON CONFLICT ("organizacao_id") DO NOTHING`;
    if (criadas > 0) await registrarHistorico(prisma, { organizacaoId, tipo: "ACAO", origem: "SISTEMA", acao: "ADESAO_PRAZO_INICIADO", motivo: "Exigência de contratação apresentada ao cliente: prazo de 5 dias corridos iniciado.", detalhes: { exigidaEm: agora.toISOString(), prazoOriginalAte: fim.toISOString() } });
    d = await ler(prisma, organizacaoId);
    s = montar(organizacaoId, d, agora, ativa);
  }
  return s;
}

const justificativaValida = (t: unknown): string => {
  const v = String(t ?? "").trim();
  if (v.length < 10) throw new LicencaErro("A justificativa é obrigatória (mínimo de 10 caracteres).", "JUSTIFICATIVA_CURTA");
  return v.slice(0, 1000);
};

/**
 * Cortesia de ADESÃO INICIAL (plataforma). Só acrescenta: novo limite = max(limite atual, agora) + dias. Não marca pagamento, não cria
 * assinatura, não altera valores. Se a exigência ainda não começou, o prazo original continua não iniciado (o limite da cortesia vale
 * sozinho; só depois dele a contagem de cinco dias começa).
 */
export async function concederCortesiaAdesao(p: { organizacaoId: string; dias: number; justificativa: string; adminId: string; agora?: Date }) {
  const agora = p.agora ?? new Date();
  const justificativa = justificativaValida(p.justificativa);
  if (!Number.isInteger(p.dias) || p.dias < CORTESIA_ADESAO_MIN_DIAS || p.dias > CORTESIA_ADESAO_MAX_DIAS) {
    throw new LicencaErro(`Informe a quantidade de dias (${CORTESIA_ADESAO_MIN_DIAS} a ${CORTESIA_ADESAO_MAX_DIAS}).`, "DIAS_INVALIDOS");
  }
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210004)`;
    const org = await tx.organizacao.findUnique({ where: { id: p.organizacaoId }, select: { id: true } });
    if (!org) throw new LicencaErro("Organização não encontrada.", "ORGANIZACAO_INEXISTENTE");
    const d = await ler(tx, org.id);
    if (d.contratado) throw new LicencaErro("Este cliente já contratou: não há adesão a prorrogar.", "JA_CONTRATADO");
    const original = d.adesao?.prazo_original_ate ?? null;
    const atual = [original, d.cortesiaAte].reduce<Date | null>((m, x) => (x && (!m || x.getTime() > m.getTime()) ? x : m), null);
    const base = atual && atual.getTime() > agora.getTime() ? atual : agora;
    const resultante = somarDias(base, p.dias);
    const c = await tx.licencaAdesaoCortesia.create({
      data: { organizacao_id: org.id, dias: p.dias, justificativa, concedida_por: p.adminId, prazo_original_ate: original, limite_anterior: atual, limite_resultante: resultante },
    });
    await registrarHistorico(tx, {
      organizacaoId: org.id,
      tipo: "ACAO",
      origem: "ADMIN",
      acao: "ADESAO_CORTESIA_CONCEDIDA",
      usuarioId: p.adminId,
      motivo: justificativa,
      detalhes: { cortesiaId: c.id, dias: p.dias, prazoOriginalAte: original?.toISOString() ?? null, limiteAnterior: atual?.toISOString() ?? null, limiteResultante: resultante.toISOString() },
    });
    return { id: c.id, limiteResultante: resultante, prazoOriginalAte: original, limiteAnterior: atual };
  });
}

export async function listarCortesiasAdesao(organizacaoId: string) {
  return prisma.licencaAdesaoCortesia.findMany({ where: { organizacao_id: organizacaoId }, orderBy: { created_at: "desc" } });
}
