import { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { configAsaas } from "@/lib/licenca/config";
import { documentoValido, somenteDigitos } from "@/lib/licenca/documento";
import { ehDataIso, fimDoContratoAnual, gerarCronograma, MESES_CONTRATO_ANUAL, somarMeses, diferencaDias } from "@/lib/licenca/cronograma";
import { prazoMinimoAte, prazoMinimoCumprido } from "@/lib/licenca/contrato";
import { CONFIG_PADRAO } from "@/lib/licenca/politica";
import { AsaasErro, criarAsaasApi, type AsaasApi } from "./asaas.client";
import { conciliarAssinatura, cancelarRemoto } from "./conciliacao.service";
import { criarNotificacoes, iso, paraDate, persistirAvaliacao, registrarHistorico, travarAssinatura } from "./nucleo";

/** Erro de regra de negócio (mensagem segura para o usuário). */
export class LicencaErro extends Error {
  constructor(mensagem: string, readonly codigo: string) {
    super(mensagem);
    this.name = "LicencaErro";
  }
}

export interface EntradaContratacao {
  organizacaoId: string;
  planoCodigo: "ANUAL" | "MENSAL";
  nome: string;
  documento: string;
  email?: string | null;
  usuarioId: string | null;
  ip: string | null;
  agora?: Date;
  api?: AsaasApi;
}

export interface ResultadoContratacao {
  assinaturaId: string;
  contratoId: string;
  /** PENDENTE = os registros internos existem, mas o Asaas ainda não aceitou (retomar depois). */
  integracao: "OK" | "PENDENTE";
  erroIntegracao?: string;
}

/** Valida os dados do contratante (servidor; nunca confia no navegador). Devolve o documento só com dígitos. */
export function validarDadosContratacao(e: Pick<EntradaContratacao, "nome" | "documento" | "email">): string {
  const documento = somenteDigitos(e.documento);
  if (e.nome.trim().length < 2) throw new LicencaErro("Informe o nome ou a razão social.", "NOME_INVALIDO");
  if (!documentoValido(documento)) throw new LicencaErro("CPF ou CNPJ inválido.", "DOCUMENTO_INVALIDO");
  if (e.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e.email)) throw new LicencaErro("E-mail inválido.", "EMAIL_INVALIDO");
  return documento;
}

/** Plano contratável: ativo e com preço definido NO SERVIDOR (o preço nunca vem do navegador). */
export async function planoContratavel(codigo: string) {
  const plano = await prisma.plano.findUnique({ where: { codigo } });
  if (!plano || !plano.ativo) throw new LicencaErro("Plano indisponível.", "PLANO_INDISPONIVEL");
  if (plano.valor_centavos === null) throw new LicencaErro("O valor deste plano ainda não foi definido. Fale com o suporte.", "PRECO_NAO_DEFINIDO");
  return { plano, valor: plano.valor_centavos };
}

/** Sob a trava de contratação: sem assinatura vigente e sem dívida vencida de assinatura anterior. Devolve a organização. */
export async function verificarPodeContratar(tx: Prisma.TransactionClient, organizacaoId: string, hoje: string) {
  const org = await tx.organizacao.findUnique({ where: { id: organizacaoId } });
  if (!org) throw new LicencaErro("Organização não encontrada.", "ORGANIZACAO_INEXISTENTE");
  const vigente = await tx.assinatura.findFirst({ where: { organizacao_id: org.id, estado: { notIn: ["CANCELADA", "ENCERRADA"] } } });
  if (vigente) throw new LicencaErro("Já existe uma assinatura vigente. Use a renovação, se for o caso.", "JA_ASSINANTE");
  // Dívida em aberto de assinatura anterior (inclusive cancelada/encerrada) não se apaga contratando de novo:
  // cobranças vencidas e não pagas precisam ser quitadas (ou tratadas pela plataforma) antes de uma nova contratação.
  const divida = await tx.cobranca.count({
    where: { assinatura: { organizacao_id: org.id }, status: { in: ["PENDENTE", "RECUSADA", "ESTORNADA"] }, vencimento: { lt: paraDate(hoje) } },
  });
  if (divida > 0) throw new LicencaErro("Há cobrança vencida de uma assinatura anterior. Regularize-a antes de contratar novamente ou fale com o suporte.", "DEBITO_PENDENTE");
  return org;
}

export async function contratarPlano(e: EntradaContratacao): Promise<ResultadoContratacao> {
  const agora = e.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const documento = validarDadosContratacao(e);

  // ÂNCORA = o dia civil (America/Sao_Paulo) em que o contrato é celebrado. A 1ª parcela vence NESSE dia e todas as demais
  // são calculadas a partir dele. Não existe vencimento escolhido pelo cliente nem "hoje + N dias".
  const primeiro = hoje;

  const { plano, valor } = await planoContratavel(e.planoCodigo);

  const criado = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const org = await verificarPodeContratar(tx, e.organizacaoId, hoje);

    await tx.organizacao.update({ where: { id: org.id }, data: { nome: e.nome.trim(), documento, email_cobranca: e.email?.trim() || null } });
    const assinatura = await tx.assinatura.create({ data: { organizacao_id: org.id, plano_id: plano.id, estado: "AGUARDANDO_PAGAMENTO" } });
    const contrato = await criarContratoComCobrancas(tx, { assinaturaId: assinatura.id, ciclo: 1, plano, valor, inicio: primeiro, agora, usuarioId: e.usuarioId, ip: e.ip });
    await registrarHistorico(tx, {
      assinaturaId: assinatura.id,
      organizacaoId: org.id,
      tipo: "ACAO",
      origem: "CLIENTE",
      acao: "CONTRATAR",
      usuarioId: e.usuarioId,
      motivo: `Plano ${plano.codigo}, ${valor} centavos/mês, contrato de ${MESES_CONTRATO_ANUAL} meses (mínimo), âncora e 1º vencimento em ${primeiro}. Aceite das condições registrado.`,
    });
    return { assinaturaId: assinatura.id, contratoId: contrato.id };
  });

  const integ = await integrarContrato(criado.contratoId, e.api, agora);
  await persistirAvaliacao(criado.assinaturaId, "CLIENTE", agora);
  return { ...criado, ...integ };
}

export async function criarContratoComCobrancas(
  tx: Prisma.TransactionClient,
  p: { assinaturaId: string; ciclo: number; plano: { codigo: string }; valor: number; inicio: string; agora: Date; usuarioId: string | null; ip: string | null; subscriptionId?: string | null }
) {
  const anual = p.plano.codigo === "ANUAL";
  const contrato = await tx.contrato.create({
    data: {
      assinatura_id: p.assinaturaId,
      ciclo_numero: p.ciclo,
      tipo: anual ? "ANUAL" : "MENSAL",
      valor_mensal_centavos: p.valor,
      parcelas_previstas: anual ? MESES_CONTRATO_ANUAL : null,
      inicio: paraDate(p.inicio),
      fim: anual ? paraDate(fimDoContratoAnual(p.inicio)) : null,
      aceite_em: p.agora,
      aceite_usuario_id: p.usuarioId,
      aceite_ip: p.ip?.slice(0, 64) ?? null,
      asaas_subscription_id: p.subscriptionId ?? null,
    },
  });
  const cronograma = gerarCronograma(p.inicio, anual ? MESES_CONTRATO_ANUAL : 1);
  await tx.cobranca.createMany({
    data: cronograma.map((c) => ({ contrato_id: contrato.id, assinatura_id: p.assinaturaId, numero_parcela: c.numero, vencimento: paraDate(c.vencimento), valor_centavos: p.valor })),
  });
  return contrato;
}

/**
 * Cria no Asaas o cliente e a assinatura do contrato (assinatura direta: aceita `maxPayments`, o Checkout não aceita).
 * Idempotente por etapas: ids já gravados não são recriados. Falha → PENDENTE (registrada); nada se perde.
 */
export async function integrarContrato(contratoId: string, api?: AsaasApi, agora: Date = new Date()): Promise<{ integracao: "OK" | "PENDENTE"; erroIntegracao?: string }> {
  const contrato = await prisma.contrato.findUnique({ where: { id: contratoId }, include: { assinatura: { include: { organizacao: true } } } });
  if (!contrato) throw new LicencaErro("Contrato não encontrado.", "CONTRATO_INEXISTENTE");
  if (contrato.asaas_subscription_id) return { integracao: "OK" };

  const assinatura = contrato.assinatura;
  const org = assinatura.organizacao;
  const falha = async (mensagem: string) => {
    await registrarHistorico(prisma, { assinaturaId: assinatura.id, organizacaoId: org.id, tipo: "ACAO", origem: "SISTEMA", acao: "INTEGRACAO_PENDENTE", motivo: mensagem.slice(0, 300) });
    return { integracao: "PENDENTE" as const, erroIntegracao: mensagem };
  };

  if (!api && !configAsaas().configurado) return falha("Integração com o Asaas ainda não configurada neste ambiente.");
  if (!org.documento) return falha("Organização sem CPF/CNPJ.");
  const cliente = api ?? criarAsaasApi();

  try {
    let customerId = assinatura.asaas_customer_id;
    if (!customerId) {
      customerId = (await cliente.criarCliente({ name: org.nome, cpfCnpj: org.documento, email: org.email_cobranca, externalReference: org.id })).id;
      await prisma.assinatura.update({ where: { id: assinatura.id }, data: { asaas_customer_id: customerId } });
    }
    const anual = contrato.tipo === "ANUAL";
    const criada = await cliente.criarAssinatura({
      customer: customerId,
      value: contrato.valor_mensal_centavos / 100,
      nextDueDate: iso(contrato.inicio),
      cycle: "MONTHLY",
      billingType: "UNDEFINED",
      description: `Conveniência União — plano ${anual ? "anual (12 mensalidades)" : "mensal"}`,
      externalReference: contrato.id,
      ...(anual ? { maxPayments: MESES_CONTRATO_ANUAL, endDate: somarMeses(iso(contrato.inicio), MESES_CONTRATO_ANUAL - 1) } : {}),
    });
    await prisma.contrato.update({ where: { id: contrato.id }, data: { asaas_subscription_id: criada.id } });
  } catch (e) {
    return falha(e instanceof AsaasErro ? e.message : "Falha inesperada ao integrar com o Asaas.");
  }
  // Traz as cobranças geradas (link da fatura). Se falhar, não é erro: a próxima conciliação completa.
  await conciliarAssinatura(assinatura.id, api ?? criarAsaasApi(), agora).catch(() => undefined);
  return { integracao: "OK" };
}

// ---------------------------------------------------------------------------
// Renovação (contrato anual): sempre por aceite explícito do cliente; nunca automática.
// ---------------------------------------------------------------------------

export async function renovarContrato(p: { assinaturaId: string; usuarioId: string | null; ip: string | null; agora?: Date; api?: AsaasApi }): Promise<ResultadoContratacao> {
  const agora = p.agora ?? new Date();
  const hoje = hojeLocal(agora);

  const novo = await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const assinatura = await tx.assinatura.findUnique({ where: { id: p.assinaturaId }, include: { plano: true, contratos: { orderBy: { ciclo_numero: "asc" } } } });
    if (!assinatura) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    if (assinatura.cancelamento_pedido_em) throw new LicencaErro("Há um cancelamento solicitado para esta assinatura.", "CANCELAMENTO_EM_ANDAMENTO");
    const ultimo = assinatura.contratos[assinatura.contratos.length - 1];
    if (!ultimo || ultimo.tipo !== "ANUAL" || !ultimo.fim) throw new LicencaErro("Apenas contratos anuais têm renovação.", "SEM_RENOVACAO");
    if (ultimo.status === "CANCELADO") throw new LicencaErro("Contrato cancelado.", "CONTRATO_CANCELADO");

    // Já renovado? (o ciclo seguinte já existe — a unicidade por ciclo também protege contra duas renovações simultâneas)
    const fim = iso(ultimo.fim);
    const janela = CONFIG_PADRAO.diasAvisoRenovacao;
    if (diferencaDias(hoje, fim) > janela) throw new LicencaErro(`A renovação abre ${janela} dias antes do fim do contrato (${fim}).`, "FORA_DA_JANELA");

    const plano = assinatura.plano;
    if (!plano.ativo || plano.valor_centavos === null) throw new LicencaErro("O valor do plano anual ainda não foi definido. Fale com o suporte.", "PRECO_NAO_DEFINIDO");
    // Renovação antes do fim: o novo contrato começa no fim do atual (continuidade; o dia de vencimento segue o mesmo).
    // Contrato já terminado: é uma nova contratação, celebrada hoje (a 1ª parcela vence hoje, como em toda contratação).
    const inicio = fim > hoje ? fim : hoje;
    const contrato = await criarContratoComCobrancas(tx, { assinaturaId: assinatura.id, ciclo: ultimo.ciclo_numero + 1, plano, valor: plano.valor_centavos, inicio, agora, usuarioId: p.usuarioId, ip: p.ip });
    await registrarHistorico(tx, {
      assinaturaId: assinatura.id,
      organizacaoId: assinatura.organizacao_id,
      tipo: "ACAO",
      origem: "CLIENTE",
      acao: "RENOVAR",
      usuarioId: p.usuarioId,
      motivo: `Renovação aceita: ciclo ${contrato.ciclo_numero}, início ${inicio}, ${plano.valor_centavos} centavos/mês`,
    });
    await criarNotificacoes(tx, { assinatura }, [
      { tipo: "RENOVACAO_CONFIRMADA", chave: `renov:${contrato.id}`, severidade: "INFO", titulo: "Renovação registrada", mensagem: `Seu novo contrato de 12 meses começa em ${inicio}. Pague a primeira mensalidade pela tela Assinatura.` },
    ]);
    return { assinaturaId: assinatura.id, contratoId: contrato.id };
  });

  const integ = await integrarContrato(novo.contratoId, p.api, agora);
  await persistirAvaliacao(novo.assinaturaId, "CLIENTE", agora);
  return { ...novo, ...integ };
}

// ---------------------------------------------------------------------------
// Cancelamento
// ---------------------------------------------------------------------------

/**
 * MENSAL: encerra a recorrência (cobranças futuras canceladas) e o acesso vale até o fim do período já pago.
 * ANUAL: apenas REGISTRA o pedido — as condições do cancelamento antecipado dependem de regra comercial ainda não
 * aprovada (nenhuma multa/saldo é calculada ou cobrada aqui); a decisão é da plataforma (`aprovarCancelamento`).
 */
export async function solicitarCancelamento(p: { assinaturaId: string; usuarioId: string | null; motivo: string; agora?: Date; api?: AsaasApi }): Promise<{ efetivadoEm: string | null }> {
  const agora = p.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const motivo = p.motivo.trim();
  if (motivo.length < 3) throw new LicencaErro("Informe o motivo do cancelamento.", "MOTIVO_OBRIGATORIO");

  const r = await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const a = await tx.assinatura.findUnique({ where: { id: p.assinaturaId }, include: { contratos: { orderBy: { ciclo_numero: "desc" }, take: 1 }, cobrancas: true } });
    if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    if (["CANCELADA", "ENCERRADA"].includes(a.estado)) throw new LicencaErro("Assinatura já encerrada.", "JA_ENCERRADA");
    if (a.cancelamento_pedido_em) throw new LicencaErro("O cancelamento já foi solicitado.", "JA_SOLICITADO");
    const contrato = a.contratos[0];
    const anual = contrato?.tipo === "ANUAL";

    // Plano B (recorrência contínua): NÃO se cancela antes de cumprir os 12 meses iniciais. A regra vale aqui, no servidor,
    // para qualquer chamada (tela, Server Action direta): a interface apenas a espelha.
    if (!anual && !prazoMinimoCumprido(iso(contrato.inicio), hoje)) {
      throw new LicencaErro(
        `O prazo mínimo de ${MESES_CONTRATO_ANUAL} meses termina em ${prazoMinimoAte(iso(contrato.inicio))}. O cancelamento da recorrência só é possível a partir dessa data.`,
        "PRAZO_MINIMO"
      );
    }

    if (anual) {
      await tx.assinatura.update({ where: { id: a.id }, data: { cancelamento_pedido_em: agora, cancelamento_motivo: motivo } });
      await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "CLIENTE", acao: "CANCELAMENTO_SOLICITADO", usuarioId: p.usuarioId, motivo });
      await criarNotificacoes(tx, { assinatura: a }, [
        { tipo: "CANCELAMENTO", chave: `canc-pedido:${a.id}`, severidade: "INFO", titulo: "Pedido de cancelamento recebido", mensagem: "Recebemos o pedido. Por ser um contrato anual, ele será analisado conforme as condições contratuais. O acesso continua normal enquanto isso." },
      ]);
      return { efetivadoEm: null as string | null, subscriptionId: null as string | null };
    }

    // Mensal: o acesso vai até o fim do período já pago (última parcela confirmada + 1 mês), no mínimo hoje.
    const pagas = a.cobrancas.filter((c) => c.status === "CONFIRMADA").sort((x, y) => y.vencimento.getTime() - x.vencimento.getTime());
    const fimPago = pagas[0] ? somarMeses(iso(pagas[0].vencimento), 1) : hoje;
    const efetivo = fimPago > hoje ? fimPago : hoje;
    await tx.assinatura.update({ where: { id: a.id }, data: { cancelamento_pedido_em: agora, cancelamento_motivo: motivo, cancelamento_efetivo_em: paraDate(efetivo) } });
    await tx.contrato.update({ where: { id: contrato.id }, data: { status: "CANCELADO" } });
    // Só as cobranças FUTURAS (a partir do fim do período já pago) são canceladas. Parcelas pagas, vencidas (dívida) e todo o
    // histórico permanecem intactos: nada é apagado, nenhum pagamento confirmado é alterado.
    await tx.cobranca.updateMany({ where: { contrato_id: contrato.id, status: { in: ["PENDENTE", "RECUSADA"] }, vencimento: { gte: paraDate(efetivo) } }, data: { status: "CANCELADA" } });
    await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "CLIENTE", acao: "CANCELAR", usuarioId: p.usuarioId, motivo, detalhes: { efetivoEm: efetivo, prazoMinimoAte: prazoMinimoAte(iso(contrato.inicio)) } });
    await criarNotificacoes(tx, { assinatura: a }, [
      { tipo: "CANCELAMENTO", chave: `canc:${a.id}`, severidade: "INFO", titulo: "Assinatura cancelada", mensagem: `Não haverá novas cobranças. O acesso segue até ${efetivo}. Seus dados ficam preservados.` },
    ]);
    return { efetivadoEm: efetivo as string | null, subscriptionId: contrato.asaas_subscription_id };
  });

  // Repassa ao Asaas FORA da transação. Se falhar, o pedido continua registrado e a conciliação repassa depois.
  if (r.subscriptionId) {
    try {
      await cancelarRemoto(p.api ?? criarAsaasApi(), r.subscriptionId);
    } catch {
      /* conciliação refaz */
    }
  }
  await persistirAvaliacao(p.assinaturaId, "CLIENTE", agora);
  return { efetivadoEm: r.efetivadoEm };
}

/** Decisão da PLATAFORMA sobre um cancelamento antecipado de contrato anual (com justificativa e data efetiva). */
export async function aprovarCancelamento(p: { assinaturaId: string; adminId: string; efetivoEm: string; justificativa: string; agora?: Date; api?: AsaasApi }): Promise<void> {
  const agora = p.agora ?? new Date();
  const hoje = hojeLocal(agora);
  if (p.justificativa.trim().length < 10) throw new LicencaErro("Informe a justificativa (mínimo 10 caracteres).", "JUSTIFICATIVA_OBRIGATORIA");
  if (!ehDataIso(p.efetivoEm) || p.efetivoEm < hoje) throw new LicencaErro("Data efetiva inválida.", "DATA_INVALIDA");

  const subId = await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const a = await tx.assinatura.findUnique({ where: { id: p.assinaturaId }, include: { contratos: { orderBy: { ciclo_numero: "desc" }, take: 1 } } });
    if (!a?.cancelamento_pedido_em) throw new LicencaErro("Não há pedido de cancelamento a aprovar.", "SEM_PEDIDO");
    if (a.cancelamento_efetivo_em) throw new LicencaErro("O cancelamento já foi aprovado.", "JA_APROVADO");
    const contrato = a.contratos[0];
    await tx.assinatura.update({ where: { id: a.id }, data: { cancelamento_efetivo_em: paraDate(p.efetivoEm) } });
    await tx.contrato.update({ where: { id: contrato.id }, data: { status: "CANCELADO" } });
    await tx.cobranca.updateMany({ where: { contrato_id: contrato.id, status: { in: ["PENDENTE", "RECUSADA"] }, vencimento: { gt: paraDate(p.efetivoEm) } }, data: { status: "CANCELADA" } });
    await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "ADMIN", acao: "CANCELAMENTO_APROVADO", usuarioId: p.adminId, motivo: p.justificativa.trim(), detalhes: { efetivoEm: p.efetivoEm } });
    return contrato.asaas_subscription_id;
  });
  if (subId) {
    try {
      await cancelarRemoto(p.api ?? criarAsaasApi(), subId);
    } catch {
      /* conciliação refaz */
    }
  }
  await persistirAvaliacao(p.assinaturaId, "ADMIN", agora);
}
