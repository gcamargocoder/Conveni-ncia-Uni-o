import { Prisma } from "@prisma/client";
import type { Assinatura, Cobranca, Contrato, LicencaCortesia, LicencaInterrupcao, Plano } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { avaliarLicenca, type EntradaPolitica, type ResultadoPolitica, type ConfigPolitica } from "@/lib/licenca/politica";
import { notificacoesDevidas, pagamentoInicialEmConfirmacao, type ContextoNotificacao, type NotificacaoDevida } from "@/lib/licenca/notificacoes";
import { VALIDADE_CONCILIACAO_MS, configAsaas } from "@/lib/licenca/config";

/** Núcleo do licenciamento: leitura do contexto, avaliação pela política e persistência (sob trava) do estado. */

export type Cliente = Prisma.TransactionClient | typeof prisma;
export type OrigemHistorico = "WEBHOOK" | "CONCILIACAO" | "SISTEMA" | "CLIENTE" | "ADMIN";

export const iso = (d: Date): string => d.toISOString().slice(0, 10);
export const paraDate = (dia: string): Date => new Date(`${dia}T00:00:00.000Z`);

export interface ContextoLicenca {
  assinatura: Assinatura;
  plano: Plano;
  contratos: Contrato[];
  cobrancas: Cobranca[];
  cortesias: LicencaCortesia[];
  /** Interrupções da recorrência no Asaas desta assinatura (a política só considera as ABERTAS do contrato vigente). */
  interrupcoes: LicencaInterrupcao[];
}

const ENCERRADOS = ["CANCELADA", "ENCERRADA"];

/** Assinatura "da vez": a vigente; se não houver, a mais recente (para exibir o histórico). */
export async function carregarContexto(c: Cliente, organizacaoId: string): Promise<ContextoLicenca | null> {
  const assinatura =
    (await c.assinatura.findFirst({ where: { organizacao_id: organizacaoId, estado: { notIn: ENCERRADOS } }, orderBy: { created_at: "desc" } })) ??
    (await c.assinatura.findFirst({ where: { organizacao_id: organizacaoId }, orderBy: { created_at: "desc" } }));
  if (!assinatura) return null;
  return carregarContextoDaAssinatura(c, assinatura.id);
}

export async function carregarContextoDaAssinatura(c: Cliente, assinaturaId: string): Promise<ContextoLicenca | null> {
  const assinatura = await c.assinatura.findUnique({ where: { id: assinaturaId }, include: { plano: true } });
  if (!assinatura) return null;
  const [contratos, cobrancas, cortesias, interrupcoes] = await Promise.all([
    c.contrato.findMany({ where: { assinatura_id: assinaturaId }, orderBy: { ciclo_numero: "asc" } }),
    c.cobranca.findMany({ where: { assinatura_id: assinaturaId }, orderBy: [{ vencimento: "asc" }, { numero_parcela: "asc" }] }),
    c.licencaCortesia.findMany({ where: { assinatura_id: assinaturaId }, orderBy: { created_at: "asc" } }),
    c.licencaInterrupcao.findMany({ where: { assinatura_id: assinaturaId }, orderBy: { created_at: "asc" } }),
  ]);
  const { plano, ...resto } = assinatura;
  return { assinatura: resto as Assinatura, plano, contratos, cobrancas, cortesias, interrupcoes };
}

/** Contrato em vigor hoje: o de maior ciclo que já começou; senão o primeiro (ainda por começar). */
export function contratoVigente(contratos: Contrato[], hoje: string): Contrato | null {
  if (contratos.length === 0) return null;
  const comecou = contratos.filter((c) => iso(c.inicio) <= hoje);
  return comecou.length > 0 ? comecou[comecou.length - 1] : contratos[0];
}

/**
 * A tolerância de 7 dias corridos é regra comercial FIXA (lib/licenca/politica.ts), igual para os dois planos.
 * As colunas planos.dias_aviso_atraso / dias_suspensao (regra antiga 5/10) ficam apenas por compatibilidade e NÃO são lidas.
 */
export function configDoPlano(_plano: Plano): Partial<ConfigPolitica> {
  return {};
}

/** null = não se aplica (sem Asaas configurado ou sem vínculo); true/false = há vínculo e a conciliação recente deu/não deu certo. */
export function conciliacaoRecente(ctx: ContextoLicenca, agora: Date): boolean | null {
  if (!configAsaas().configurado) return null;
  if (!ctx.contratos.some((c) => c.asaas_subscription_id)) return null;
  const ok = ctx.assinatura.conciliada_ok_em;
  return ok !== null && agora.getTime() - ok.getTime() < VALIDADE_CONCILIACAO_MS;
}

export function montarEntrada(ctx: ContextoLicenca, hoje: string, agora: Date): { entrada: EntradaPolitica; contrato: Contrato } | null {
  const contrato = contratoVigente(ctx.contratos, hoje);
  if (!contrato) return null;
  const a = ctx.assinatura;
  const renovado = ctx.contratos.some((c) => c.ciclo_numero > contrato.ciclo_numero && c.status !== "CANCELADO");
  const override =
    a.override_estado === "SUSPENSA" || a.override_estado === "LIBERADA"
      ? { estado: a.override_estado as "SUSPENSA" | "LIBERADA", ate: a.override_ate ? iso(a.override_ate) : null }
      : null;
  const aberta = ctx.interrupcoes.find((i) => i.contrato_id === contrato.id && i.estado === "ABERTA") ?? null;
  const entrada: EntradaPolitica = {
    hoje,
    contrato: {
      tipo: contrato.tipo as "ANUAL" | "MENSAL",
      status: contrato.status as "AGUARDANDO_PAGAMENTO" | "ATIVO" | "ENCERRADO" | "CANCELADO",
      inicio: iso(contrato.inicio),
      fim: contrato.fim ? iso(contrato.fim) : null,
      parcelas_previstas: contrato.parcelas_previstas,
      renovado,
    },
    cobrancas: ctx.cobrancas
      .filter((c) => c.contrato_id === contrato.id)
      .map((c) => ({ id: c.id, numero_parcela: c.numero_parcela, vencimento: iso(c.vencimento), status: c.status as "PENDENTE" | "CONFIRMADA" | "RECUSADA" | "ESTORNADA" | "CANCELADA" })),
    cancelamentoEfetivoEm: a.cancelamento_efetivo_em ? iso(a.cancelamento_efetivo_em) : null,
    override,
    cortesias: ctx.cortesias.map((x) => ({ cobranca_id: x.cobranca_id, limite: iso(x.limite_resultante) })),
    conciliacaoRecente: conciliacaoRecente(ctx, agora),
    interrupcao: aberta ? { id: aberta.id, inicio: iso(aberta.inicio), ultimoDia: iso(aberta.ultimo_dia) } : null,
    config: configDoPlano(ctx.plano),
  };
  return { entrada, contrato };
}

export function statusDoContrato(c: Contrato, cobrancas: Cobranca[], hoje: string): Contrato["status"] {
  if (c.status === "CANCELADO") return "CANCELADO";
  if (c.tipo === "ANUAL" && c.fim && hoje >= iso(c.fim)) return "ENCERRADO";
  return cobrancas.some((x) => x.contrato_id === c.id && x.status === "CONFIRMADA") ? "ATIVO" : "AGUARDANDO_PAGAMENTO";
}

/** Dados que as notificações precisam além do estado: cobrança em aberto e nome da empresa. */
export function contextoNotificacao(ctx: ContextoLicenca, contrato: Contrato, r: ResultadoPolitica, organizacao?: string, agora: Date = new Date()): ContextoNotificacao {
  const cob = r.cobrancaEmAbertoId ? ctx.cobrancas.find((c) => c.id === r.cobrancaEmAbertoId) : undefined;
  return {
    pagamentoInicialEmConfirmacao: cob
      ? pagamentoInicialEmConfirmacao({ numeroParcela: cob.numero_parcela, status: cob.status, vencimento: iso(cob.vencimento), contratoInicio: iso(contrato.inicio), cicloNumero: contrato.ciclo_numero, contratoCriadoEm: contrato.created_at, agora })
      : false,
    contratoId: contrato.id,
    contratoTipo: contrato.tipo as "ANUAL" | "MENSAL",
    organizacao,
    cobranca: cob ? { numero_parcela: cob.numero_parcela, vencimento: iso(cob.vencimento), valor_centavos: cob.valor_centavos, status: cob.status } : null,
  };
}

export interface AvaliacaoLicenca {
  semAssinatura: boolean;
  resultado: ResultadoPolitica | null;
  contexto: ContextoLicenca | null;
  contrato: Contrato | null;
  hoje: string;
}

export function avaliarContexto(ctx: ContextoLicenca, agora: Date): AvaliacaoLicenca {
  const hoje = hojeLocal(agora);
  const m = montarEntrada(ctx, hoje, agora);
  return { semAssinatura: false, resultado: m ? avaliarLicenca(m.entrada) : null, contexto: ctx, contrato: m?.contrato ?? null, hoje };
}

export async function travarAssinatura(tx: Prisma.TransactionClient, assinaturaId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM assinaturas WHERE id = ${assinaturaId}::uuid FOR UPDATE`;
}

export async function registrarHistorico(
  c: Cliente,
  h: {
    assinaturaId?: string | null;
    organizacaoId?: string | null;
    tipo: "ESTADO" | "ACAO";
    origem: OrigemHistorico;
    deEstado?: string | null;
    paraEstado?: string | null;
    acao?: string;
    motivo?: string | null;
    usuarioId?: string | null;
    detalhes?: Prisma.InputJsonValue;
  }
): Promise<void> {
  await c.licencaHistorico.create({
    data: {
      assinatura_id: h.assinaturaId ?? null,
      organizacao_id: h.organizacaoId ?? null,
      tipo: h.tipo,
      origem: h.origem,
      de_estado: h.deEstado ?? null,
      para_estado: h.paraEstado ?? null,
      acao: h.acao ?? null,
      motivo: h.motivo ?? null,
      usuario_id: h.usuarioId ?? null,
      detalhes: h.detalhes ?? undefined,
    },
  });
}

export async function criarNotificacoes(c: Cliente, ctx: Pick<ContextoLicenca, "assinatura">, itens: NotificacaoDevida[]): Promise<number> {
  if (itens.length === 0) return 0;
  const r = await c.licencaNotificacao.createMany({
    data: itens.map((n) => ({
      organizacao_id: ctx.assinatura.organizacao_id,
      assinatura_id: ctx.assinatura.id,
      tipo: n.tipo,
      chave: n.chave,
      severidade: n.severidade,
      titulo: n.titulo,
      mensagem: n.mensagem,
      destino: n.destino ?? "CLIENTE",
      email_status: "NAO_CONFIGURADO", // sem provedor de e-mail configurado: nunca fingimos o envio
    })),
    skipDuplicates: true,
  });
  return r.count;
}

/**
 * Grava o que mudou (estado da assinatura, status dos contratos, notificações) — SOB TRAVA da assinatura e a partir de
 * dados recarregados, para que requisições simultâneas não dupliquem histórico nem notificações.
 * Só abre a transação se realmente há algo a gravar.
 */
export async function persistirAvaliacao(assinaturaId: string, origem: OrigemHistorico, agora: Date = new Date()): Promise<AvaliacaoLicenca> {
  const ctx0 = await carregarContextoDaAssinatura(prisma, assinaturaId);
  if (!ctx0) return { semAssinatura: true, resultado: null, contexto: null, contrato: null, hoje: hojeLocal(agora) };
  const av0 = avaliarContexto(ctx0, agora);
  if (!av0.resultado || !av0.contrato || !(await precisaPersistir(ctx0, av0, agora))) return av0;

  return prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, assinaturaId);
    const ctx = (await carregarContextoDaAssinatura(tx, assinaturaId))!;
    const av = avaliarContexto(ctx, agora);
    if (!av.resultado || !av.contrato) return av;
    const r = av.resultado;
    const deEstado = ctx.assinatura.estado;

    for (const c of ctx.contratos) {
      const novo = statusDoContrato(c, ctx.cobrancas, av.hoje);
      if (novo !== c.status) await tx.contrato.update({ where: { id: c.id }, data: { status: novo } });
    }
    if (deEstado !== r.estado) {
      await tx.assinatura.update({ where: { id: assinaturaId }, data: { estado: r.estado } });
      await registrarHistorico(tx, {
        assinaturaId,
        organizacaoId: ctx.assinatura.organizacao_id,
        tipo: "ESTADO",
        origem,
        deEstado,
        paraEstado: r.estado,
        motivo: r.mensagem,
        detalhes: { acesso: r.acesso, diasAtraso: r.diasAtraso, suspensaoAdiadaPorVerificacao: r.suspensaoAdiadaPorVerificacao },
      });
      if (deEstado === "SUSPENSA" && r.acesso === "LIBERADO") {
        await criarNotificacoes(tx, ctx, [
          {
            tipo: "REATIVACAO",
            chave: `reativ:${assinaturaId}:${av.hoje}`,
            severidade: "INFO",
            titulo: "Acesso reativado",
            mensagem: r.cortesiaVigente
              ? `O acesso foi liberado por um prazo adicional de cortesia até ${r.cortesiaAte}. A parcela continua pendente: regularize o pagamento.`
              : "O pagamento foi confirmado e o acesso ao sistema foi liberado novamente.",
          },
        ]);
      }
    }
    const org = r.cobrancaEmAbertoId || r.interrupcao ? await tx.organizacao.findUnique({ where: { id: ctx.assinatura.organizacao_id }, select: { nome: true } }) : null;
    await criarNotificacoes(tx, ctx, notificacoesDevidas(r, contextoNotificacao(ctx, av.contrato, r, org?.nome, agora)));
    return { ...av, contexto: (await carregarContextoDaAssinatura(tx, assinaturaId))! };
  });
}

async function precisaPersistir(ctx: ContextoLicenca, av: AvaliacaoLicenca, agora: Date): Promise<boolean> {
  const r = av.resultado!;
  if (ctx.assinatura.estado !== r.estado) return true;
  if (ctx.contratos.some((c) => statusDoContrato(c, ctx.cobrancas, av.hoje) !== c.status)) return true;
  const devidas = notificacoesDevidas(r, contextoNotificacao(ctx, av.contrato!, r, undefined, agora));
  if (devidas.length === 0) return false;
  // Consulta barata: só abre transação se alguma notificação ainda não existe.
  const existentes = await prisma.licencaNotificacao.count({ where: { assinatura_id: ctx.assinatura.id, chave: { in: devidas.map((d) => d.chave) } } });
  return existentes < devidas.length;
}
