import { prisma } from "../prisma/client";
import { licenciamentoAtivo, configAsaas } from "@/lib/licenca/config";
import { checkoutEmAndamento } from "./checkout.service";
import { reprocessarEventosComErro } from "./webhook.service";
import { diferencaDias } from "@/lib/licenca/cronograma";
import { CONFIG_PADRAO } from "@/lib/licenca/politica";
import { prazoMinimoAte, prazoMinimoCumprido, ROTULO_PLANO, rotuloDoPlano } from "@/lib/licenca/contrato";
import { avaliarOrganizacao, organizacaoDaInstalacao } from "./avaliacao.service";
import { iso } from "./nucleo";

/** DTO serializável da tela Assinatura (nenhum segredo, nenhum id do Asaas além do que o cliente precisa ver). */

export interface PlanoPainel {
  codigo: "ANUAL" | "MENSAL";
  nome: string;
  descricao: string;
  valorCentavos: number | null;
  adesaoCentavos: number | null;
  mesesContrato: number | null;
  disponivel: boolean;
}

export interface CobrancaPainel {
  id: string;
  contrato: number;
  numero: number;
  vencimento: string;
  valorCentavos: number;
  situacao: "PAGA" | "PENDENTE" | "VENCIDA" | "RECUSADA" | "ESTORNADA" | "CANCELADA";
  faturaUrl: string | null;
  pagaEm: string | null;
}

export interface NotificacaoPainel {
  id: string;
  tipo: string;
  severidade: string;
  titulo: string;
  mensagem: string;
  lida: boolean;
  em: string;
  email: string;
}

export interface PainelAssinatura {
  licenciamentoAtivo: boolean;
  asaasConfigurado: boolean;
  ambienteAsaas: string;
  organizacao: { id: string; nome: string; temDocumento: boolean } | null;
  planos: PlanoPainel[];
  assinatura: null | {
    id: string;
    planoCodigo: string;
    planoNome: string;
    tipo: "ANUAL" | "MENSAL";
    /** true = Plano B (recorrência contínua depois dos 12 meses iniciais). */
    recorrente: boolean;
    /** Fim do prazo mínimo de 12 meses (âncora + 12 meses). */
    prazoMinimoAte: string;
    /** O cliente pode cancelar agora? (Plano B só depois do prazo mínimo; Plano A só gera pedido analisado.) */
    podeCancelar: boolean;
    valorMensalCentavos: number;
    estado: string;
    acesso: string;
    mensagem: string;
    avisoNivel: number;
    ciclo: number;
    inicio: string;
    fim: string | null;
    proximoVencimento: string | null;
    parcelasPagas: number;
    parcelasPrevistas: number | null;
    parcelasPendentes: number | null;
    diasAtraso: number | null;
    diasRestantesParaSuspensao: number | null;
    suspensaoEm: string | null;
    /** Último dia dos 7 dias de tolerância (vencimento + 7). */
    fimTolerancia: string | null;
    /** Último dia liberado por cortesia da administração, se houver. */
    cortesiaAte: string | null;
    cortesiaVigente: boolean;
    /** A cobrança automática (cartão) foi recusada/falhou: é falha de pagamento, o contrato segue vigente. */
    cobrancaRecusada: boolean;
    avisoRenovacao: boolean;
    diasParaFim: number | null;
    podeRenovar: boolean;
    cancelamentoSolicitado: boolean;
    cancelamentoEfetivoEm: string | null;
    integracaoPendente: boolean;
    liberadoManualmente: boolean;
  };
  cobrancas: CobrancaPainel[];
  notificacoes: NotificacaoPainel[];
  /** Contratação pelo Checkout do Asaas em andamento (ainda NÃO é pagamento nem contrato). */
  checkout: { status: "ABERTO" | "INCERTO" | "PAGO" | "CRIANDO"; planoCodigo: string; link: string | null; expiraEm: string } | null;
}

export async function obterPainel(): Promise<PainelAssinatura> {
  const org = await organizacaoDaInstalacao();
  const planosDb = await prisma.plano.findMany({ orderBy: { codigo: "asc" } });
  const planos: PlanoPainel[] = planosDb.map((p) => ({
    codigo: p.codigo as "ANUAL" | "MENSAL",
    nome: rotuloDoPlano(p.codigo),
    descricao: ROTULO_PLANO[p.codigo as "ANUAL" | "MENSAL"]?.descricao ?? "",
    valorCentavos: p.valor_centavos,
    adesaoCentavos: p.adesao_centavos,
    mesesContrato: 12, // os DOIS planos têm contrato inicial de 12 meses
    disponivel: p.ativo && p.valor_centavos !== null,
  }));
  const base: PainelAssinatura = {
    licenciamentoAtivo: licenciamentoAtivo(),
    asaasConfigurado: configAsaas().configurado,
    ambienteAsaas: configAsaas().ambiente,
    organizacao: org ? { id: org.id, nome: org.nome, temDocumento: Boolean(org.documento) } : null,
    planos,
    assinatura: null,
    cobrancas: [],
    notificacoes: [],
    checkout: null,
  };
  if (!org) return base;

  // Contratação por Checkout em andamento: encerra abandonos e retoma eventos que falharam por indisponibilidade do Asaas.
  const emAndamento = await checkoutEmAndamento(org.id).catch(() => null);
  if (emAndamento) {
    if (configAsaas().configurado) await reprocessarEventosComErro().catch(() => 0);
    const atual = await checkoutEmAndamento(org.id).catch(() => null);
    if (atual) base.checkout = { status: atual.status as "ABERTO" | "INCERTO" | "PAGO" | "CRIANDO", planoCodigo: atual.plano_codigo, link: atual.status === "ABERTO" ? atual.link : null, expiraEm: atual.expira_em.toISOString() };
  }

  const av = await avaliarOrganizacao(org.id);
  const notifs = await prisma.licencaNotificacao.findMany({ where: { organizacao_id: org.id, destino: "CLIENTE" }, orderBy: { created_at: "desc" }, take: 30 });
  base.notificacoes = notifs.map((n) => ({
    id: n.id,
    tipo: n.tipo,
    severidade: n.severidade,
    titulo: n.titulo,
    mensagem: n.mensagem,
    lida: n.lida_em !== null,
    em: n.created_at.toISOString(),
    email: n.email_status,
  }));
  if (av.semAssinatura || !av.contexto || !av.resultado || !av.contrato) return base;

  const { contexto: ctx, resultado: r, contrato, hoje } = av;
  const nomeContrato = new Map(ctx.contratos.map((c) => [c.id, c.ciclo_numero]));
  base.cobrancas = ctx.cobrancas
    .filter((c) => c.status !== "CANCELADA" || c.asaas_payment_id)
    .map((c) => {
      const venc = iso(c.vencimento);
      const situacao: CobrancaPainel["situacao"] =
        c.status === "CONFIRMADA" ? "PAGA" : c.status === "PENDENTE" ? (venc < hoje ? "VENCIDA" : "PENDENTE") : (c.status as "RECUSADA" | "ESTORNADA" | "CANCELADA");
      return { id: c.id, contrato: nomeContrato.get(c.contrato_id) ?? 1, numero: c.numero_parcela, vencimento: venc, valorCentavos: c.valor_centavos, situacao, faturaUrl: c.fatura_url, pagaEm: c.paga_em?.toISOString() ?? null };
    });

  const ultimo = ctx.contratos[ctx.contratos.length - 1];
  const podeRenovar =
    ultimo.tipo === "ANUAL" && ultimo.status !== "CANCELADO" && !ctx.assinatura.cancelamento_pedido_em && ultimo.fim !== null && diferencaDias(hoje, iso(ultimo.fim)) <= CONFIG_PADRAO.diasAvisoRenovacao;
  base.assinatura = {
    id: ctx.assinatura.id,
    planoCodigo: ctx.plano.codigo,
    planoNome: rotuloDoPlano(ctx.plano.codigo),
    tipo: contrato.tipo as "ANUAL" | "MENSAL",
    recorrente: contrato.tipo === "MENSAL",
    prazoMinimoAte: prazoMinimoAte(iso(contrato.inicio)),
    podeCancelar: contrato.tipo === "ANUAL" || prazoMinimoCumprido(iso(contrato.inicio), hoje),
    valorMensalCentavos: contrato.valor_mensal_centavos,
    estado: r.estado,
    acesso: r.acesso,
    mensagem: r.mensagem,
    avisoNivel: r.avisoNivel,
    ciclo: contrato.ciclo_numero,
    inicio: iso(contrato.inicio),
    fim: contrato.fim ? iso(contrato.fim) : null,
    proximoVencimento: r.proximoVencimento,
    parcelasPagas: r.parcelasPagas,
    parcelasPrevistas: r.parcelasPrevistas,
    parcelasPendentes: r.parcelasPendentes,
    diasAtraso: r.diasAtraso,
    diasRestantesParaSuspensao: r.diasRestantesParaSuspensao,
    suspensaoEm: r.suspensaoEm,
    fimTolerancia: r.fimTolerancia,
    cortesiaAte: r.cortesiaAte,
    cortesiaVigente: r.cortesiaVigente,
    cobrancaRecusada: ctx.cobrancas.some((c) => c.id === r.cobrancaEmAbertoId && c.status === "RECUSADA"),
    avisoRenovacao: r.avisoRenovacao,
    diasParaFim: r.diasParaFimContrato,
    podeRenovar,
    cancelamentoSolicitado: Boolean(ctx.assinatura.cancelamento_pedido_em),
    cancelamentoEfetivoEm: ctx.assinatura.cancelamento_efetivo_em ? iso(ctx.assinatura.cancelamento_efetivo_em) : null,
    integracaoPendente: ctx.contratos.some((c) => c.status !== "CANCELADO" && !c.asaas_subscription_id),
    liberadoManualmente: r.liberadoManualmente,
  };
  return base;
}
