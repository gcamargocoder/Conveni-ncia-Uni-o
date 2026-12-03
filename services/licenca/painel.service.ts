import { prisma } from "../prisma/client";
import { licenciamentoAtivo, configAsaas, contratacaoRealFechada } from "@/lib/licenca/config";
import { consultarAdesao } from "./adesao.service";
import { preCadastroDaOrganizacao, type SituacaoPreCadastro } from "./precadastro.service";
import { checkoutEmAndamento } from "./checkout.service";
import { existePendenciaAberta } from "./pendencia.service";
import { reprocessarEventosComErro } from "./webhook.service";
import { diferencaDias, somarDiasIso } from "@/lib/licenca/cronograma";
import { dentroDoArrependimento, DIAS_ARREPENDIMENTO } from "@/lib/contrato/regras";
import { CONFIG_PADRAO } from "@/lib/licenca/politica";
import { prazoMinimoAte, prazoMinimoCumprido, ROTULO_PLANO, rotuloDoPlano } from "@/lib/licenca/contrato";
import { avaliarOrganizacao, organizacaoDaInstalacao } from "./avaliacao.service";
import { iso } from "./nucleo";
import { listarAceitesDaOrganizacao, type AceiteResumo } from "./aceite.service";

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

/** Adesão obrigatória vista pelo cliente na tela Assinatura (só quando a política está ligada e ele ainda não contratou). */
export interface AdesaoPainel {
  situacao: string;
  prazoAte: string | null;
  prazoOriginalAte: string | null;
  prorrogado: boolean;
  diasRestantes: number | null;
}

export interface PainelAssinatura {
  /** Pré-cadastro da organização (preenche a tela e diz o que falta). Nunca é contratação. */
  preCadastro?: SituacaoPreCadastro | null;
  adesao?: AdesaoPainel | null;
  licenciamentoAtivo: boolean;
  asaasConfigurado: boolean;
  ambienteAsaas: string;
  /** false = contratação real fechada (produção sem CONTRATACAO_REAL_ATIVA): o cliente lê planos e contrato, mas não contrata. */
  contratacaoAberta: boolean;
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
    /**
     * O cliente pode PEDIR o cancelamento agora? Nos DOIS planos, a qualquer momento enquanto a assinatura vigora e não há pedido:
     * antes dos 12 meses é rescisão antecipada (multa de 20% calculada e informada, nunca cobrada automaticamente).
     */
    podeCancelar: boolean;
    /** true = o compromisso inicial de 12 meses ainda não terminou (o pedido de cancelamento seria rescisão antecipada). */
    rescisaoAntecipada: boolean;
    /** Último dia do direito de arrependimento (7 dias da contratação), se ainda estiver dentro do prazo; senão null. */
    arrependimentoAte: string | null;
    /** Pedido de cancelamento registrado (tipo, multa calculada no pedido, demonstrativo) ou null. */
    cancelamento: null | { tipo: string | null; pedidoEm: string; multaCentavos: number; memoria: string[]; efetivoEm: string | null };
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
    /** Recorrência interrompida no Asaas e ainda não regularizada (prazo de 7 dias corridos), ou null. */
    recorrenciaInterrompida: null | { inicio: string; ultimoDia: string; suspensaoEm: string; diasRestantes: number; vencida: boolean };
  };
  cobrancas: CobrancaPainel[];
  notificacoes: NotificacaoPainel[];
  /** Contratos aceitos desta organização (o mais recente é o vigente; os demais, o histórico). Sem o texto integral. */
  contratosAceitos: AceiteResumo[];
  /** Contratação pelo Checkout do Asaas em andamento (ainda NÃO é pagamento nem contrato). */
  checkout: { status: "ABERTO" | "INCERTO" | "PAGO" | "CRIANDO"; planoCodigo: string; link: string | null; expiraEm: string; expirado?: boolean } | null;
  /** Última tentativa de pagamento que expirou sem pagamento (últimas 24 h, sem assinatura): só informa e deixa contratar de novo. */
  checkoutExpirado?: { planoCodigo: string; expiraEm: string } | null;
  /** Há ocorrência financeira em análise pelo suporte (sem detalhes técnicos). O cliente NÃO é tratado como inadimplente por causa dela. */
  pendenciaEmAnalise?: boolean;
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
    contratacaoAberta: !contratacaoRealFechada(),
    organizacao: org ? { id: org.id, nome: org.nome, temDocumento: Boolean(org.documento) } : null,
    planos,
    assinatura: null,
    cobrancas: [],
    notificacoes: [],
    contratosAceitos: [],
    checkout: null,
  };
  if (!org) return base;
  base.preCadastro = preCadastroDaOrganizacao(org);
  const ad = await consultarAdesao(org.id).catch(() => null);
  if (ad && ad.situacao !== "INATIVA" && ad.situacao !== "CONTRATADA") {
    base.adesao = { situacao: ad.situacao, prazoAte: ad.prazoEfetivoAte?.toISOString() ?? null, prazoOriginalAte: ad.prazoOriginalAte?.toISOString() ?? null, prorrogado: ad.prorrogado, diasRestantes: ad.diasRestantes };
  }
  base.contratosAceitos = await listarAceitesDaOrganizacao(org.id);

  // Contratação por Checkout em andamento: encerra abandonos e retoma eventos que falharam por indisponibilidade do Asaas.
  const emAndamento = await checkoutEmAndamento(org.id).catch(() => null);
  if (emAndamento) {
    if (configAsaas().configurado) await reprocessarEventosComErro().catch(() => 0);
    const atual = await checkoutEmAndamento(org.id).catch(() => null);
    if (atual) {
      // O link de um Checkout vencido nunca é oferecido (o servidor também recusa; aqui só a tela).
      const expirado = atual.expira_em.getTime() <= Date.now();
      base.checkout = { status: atual.status as "ABERTO" | "INCERTO" | "PAGO" | "CRIANDO", planoCodigo: atual.plano_codigo, link: atual.status === "ABERTO" && !expirado ? atual.link : null, expiraEm: atual.expira_em.toISOString(), expirado };
    }
  }
  if (!base.checkout) {
    const ultima = await prisma.licencaCheckout.findFirst({ where: { organizacao_id: org.id, finalidade: "CONTRATACAO", status: "EXPIRADO", expira_em: { gte: new Date(Date.now() - 24 * 3_600_000) } }, orderBy: { expira_em: "desc" }, select: { plano_codigo: true, expira_em: true } });
    if (ultima) base.checkoutExpirado = { planoCodigo: ultima.plano_codigo, expiraEm: ultima.expira_em.toISOString() };
  }
  base.pendenciaEmAnalise = await existePendenciaAberta(prisma, org.id).catch(() => false);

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
    podeCancelar: !ctx.assinatura.cancelamento_pedido_em,
    rescisaoAntecipada: !prazoMinimoCumprido(iso(contrato.inicio), hoje),
    arrependimentoAte: dentroDoArrependimento(iso(contrato.inicio), hoje) ? somarDiasIso(iso(contrato.inicio), DIAS_ARREPENDIMENTO) : null,
    cancelamento: ctx.assinatura.cancelamento_pedido_em
      ? {
          tipo: ctx.assinatura.cancelamento_tipo,
          pedidoEm: ctx.assinatura.cancelamento_pedido_em.toISOString(),
          multaCentavos: ctx.assinatura.cancelamento_multa_centavos ?? 0,
          memoria: ((ctx.assinatura.cancelamento_demonstrativo as { memoria?: string[] } | null)?.memoria ?? []).slice(0, 20),
          efetivoEm: ctx.assinatura.cancelamento_efetivo_em ? iso(ctx.assinatura.cancelamento_efetivo_em) : null,
        }
      : null,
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
    recorrenciaInterrompida: r.interrupcao ? { inicio: r.interrupcao.inicio, ultimoDia: r.interrupcao.ultimoDia, suspensaoEm: r.interrupcao.suspensaoEm, diasRestantes: r.interrupcao.diasRestantes, vencida: r.interrupcao.vencida } : null,
  };
  return base;
}
