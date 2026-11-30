import { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { configAsaas } from "@/lib/licenca/config";
import { documentoValido, somenteDigitos } from "@/lib/licenca/documento";
import { ehDataIso, fimDoContratoAnual, gerarCronograma, MESES_CONTRATO_ANUAL, somarDiasIso, somarMeses, diferencaDias } from "@/lib/licenca/cronograma";
import { calcularMultaRescisao, dentroDoArrependimento, DIAS_ARREPENDIMENTO, MARCO_ARREPENDIMENTO, type DemonstrativoMulta } from "@/lib/contrato/regras";
import { reaisContrato } from "@/lib/contrato/formatar";
import { prazoMinimoAte, prazoMinimoCumprido } from "@/lib/licenca/contrato";
import { CONFIG_PADRAO } from "@/lib/licenca/politica";
import { AsaasErro, criarAsaasApi, type AsaasApi } from "./asaas.client";
import { conciliarAssinatura, cancelarRemoto } from "./conciliacao.service";
import { garantirLimiteDoContrato } from "./limite-asaas.service";
import { resolverClienteAsaas } from "./cliente-asaas.service";
import { criarNotificacoes, iso, paraDate, persistirAvaliacao, registrarHistorico, travarAssinatura } from "./nucleo";
import { validarAceiteParaUso, vincularAceiteAoContrato } from "./aceite-uso";

import { LicencaErro } from "./erro";
import { abrirRestituicaoDeArrependimento, definirValorFinalDaMulta, registrarMultaDoPedido } from "./financeiro-admin.service";

export { LicencaErro };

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

/** Criação DIRETA de contrato (legado/uso interno): também exige o aceite do contrato, validado e consumido na mesma transação. */
export interface EntradaContratarPlano extends EntradaContratacao {
  aceiteId: string;
}

export interface ResultadoContratacao {
  assinaturaId: string;
  contratoId: string;
  /** PENDENTE = os registros internos existem, mas o Asaas ainda não aceitou (retomar depois). */
  integracao: "OK" | "PENDENTE";
  erroIntegracao?: string;
}

/** Telefone e endereço gravados no aceite, para o cadastro da organização (nulos nos aceites antigos: o cadastro anterior é mantido). */
export function cadastroDoAceite(a: { contratante_telefone: string | null; contratante_cep: string | null; contratante_logradouro: string | null; contratante_numero: string | null; contratante_complemento: string | null; contratante_bairro: string | null; contratante_cidade: string | null; contratante_uf: string | null }) {
  if (!a.contratante_cep) return {};
  return { telefone: a.contratante_telefone, cep: a.contratante_cep, logradouro: a.contratante_logradouro, numero: a.contratante_numero, complemento: a.contratante_complemento, bairro: a.contratante_bairro, cidade: a.contratante_cidade, uf: a.contratante_uf };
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

export async function contratarPlano(e: EntradaContratarPlano): Promise<ResultadoContratacao> {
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
    // sem aceite válido do contrato (plano, valor, versão, data e usuário conferidos) não há contrato nem chamada ao Asaas
    const aceite = await validarAceiteParaUso(tx, { aceiteId: e.aceiteId, organizacaoId: org.id, usuarioId: e.usuarioId, finalidade: "CONTRATACAO", planoCodigo: e.planoCodigo, valorMensalCentavos: valor, ancora: primeiro, agora });

    await tx.organizacao.update({ where: { id: org.id }, data: { nome: aceite.contratante_nome, documento: aceite.contratante_documento, email_cobranca: aceite.contratante_email, ...cadastroDoAceite(aceite) } });
    const assinatura = await tx.assinatura.create({ data: { organizacao_id: org.id, plano_id: plano.id, estado: "AGUARDANDO_PAGAMENTO" } });
    const contrato = await criarContratoComCobrancas(tx, { assinaturaId: assinatura.id, ciclo: 1, plano, valor, inicio: primeiro, agora, usuarioId: e.usuarioId, ip: e.ip });
    await vincularAceiteAoContrato(tx, aceite.id, contrato.id, assinatura.id);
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
      // Plano A ligado ao Asaas: o limite de 12 cobranças ainda NÃO foi conferido (a proteção confirma ou corrige logo em seguida).
      ...(anual && p.subscriptionId ? { limite_asaas_status: "PENDENTE", limite_asaas_esperado: MESES_CONTRATO_ANUAL } : {}),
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
      // Nunca cria cadastro em duplicidade: reaproveita o cadastro confirmado do Asaas (só leitura) e interrompe se houver um não reaproveitável.
      const decisao = await resolverClienteAsaas(cliente, org.id, { documento: org.documento, nome: org.nome });
      if (decisao.tipo === "BLOQUEAR") return falha(decisao.mensagem);
      customerId = decisao.tipo === "REUTILIZAR" ? decisao.clienteId : (await cliente.criarCliente({ name: org.nome, cpfCnpj: org.documento, email: org.email_cobranca, externalReference: org.id })).id;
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
    await prisma.$transaction([
      prisma.contrato.update({ where: { id: contrato.id }, data: { asaas_subscription_id: criada.id, ...(anual ? { limite_asaas_status: "PENDENTE", limite_asaas_esperado: MESES_CONTRATO_ANUAL } : {}) } }),
      prisma.contratoAssinaturaAsaas.create({ data: { contrato_id: contrato.id, asaas_subscription_id: criada.id, asaas_customer_id: customerId, origem: "DIRETA" } }),
    ]);
  } catch (e) {
    return falha(e instanceof AsaasErro ? e.message : "Falha inesperada ao integrar com o Asaas.");
  }
  // Traz as cobranças geradas (link da fatura). Se falhar, não é erro: a próxima conciliação completa.
  await conciliarAssinatura(assinatura.id, api ?? criarAsaasApi(), agora).catch(() => undefined);
  if (contrato.tipo === "ANUAL") await garantirLimiteDoContrato(contrato.id, { api: api ?? criarAsaasApi(), agora }).catch(() => undefined);
  return { integracao: "OK" };
}

// ---------------------------------------------------------------------------
// Renovação (contrato anual): sempre por aceite explícito do cliente; nunca automática.
// ---------------------------------------------------------------------------

export async function renovarContrato(p: { assinaturaId: string; usuarioId: string | null; ip: string | null; aceiteId: string; agora?: Date; api?: AsaasApi }): Promise<ResultadoContratacao> {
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
    // RENOVAÇÃO = novo contrato: só com o aceite do contrato (versão vigente, mesmo plano/valor e a data de início do novo contrato)
    const aceite = await validarAceiteParaUso(tx, { aceiteId: p.aceiteId, organizacaoId: assinatura.organizacao_id, usuarioId: p.usuarioId, finalidade: "RENOVACAO", planoCodigo: plano.codigo as "ANUAL" | "MENSAL", valorMensalCentavos: plano.valor_centavos, ancora: inicio, agora });
    const contrato = await criarContratoComCobrancas(tx, { assinaturaId: assinatura.id, ciclo: ultimo.ciclo_numero + 1, plano, valor: plano.valor_centavos, inicio, agora, usuarioId: p.usuarioId, ip: p.ip });
    await vincularAceiteAoContrato(tx, aceite.id, contrato.id, assinatura.id);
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

export type TipoCancelamento = "RESCISAO_ANTECIPADA" | "ARREPENDIMENTO" | "APOS_PRAZO_MINIMO";

export interface DemonstrativoCancelamento {
  /** O que o pedido seria HOJE: antes do compromisso mínimo (multa), depois dele (sem multa). */
  situacao: "ANTES_DO_PRAZO_MINIMO" | "PRAZO_MINIMO_CUMPRIDO";
  prazoMinimoAte: string;
  /** O direito de arrependimento (sem multa) ainda está dentro do prazo? */
  arrependimentoAte: string | null;
  /** Demonstrativo da multa de 20% (só calcula; nunca cobra). `null` quando não há compromisso a cumprir. */
  multa: DemonstrativoMulta;
}

export interface PedidoCancelamento {
  /** Só o Plano B depois dos 12 meses encerra na hora; nos demais casos o pedido fica PENDENTE de tratamento da SYSGC. */
  efetivadoEm: string | null;
  pendente: boolean;
  tipo: TipoCancelamento;
  multaCentavos: number;
  /** true = o pedido já existia (clique duplicado/repetido): nada novo foi gravado. */
  repetido: boolean;
  demonstrativo: DemonstrativoMulta | null;
}

const MSG_CIENCIA = "Para pedir o cancelamento antecipado é preciso confirmar que você viu o demonstrativo da multa de 20%.";

/**
 * Demonstrativo do cancelamento HOJE, sem gravar nada (a tela mostra antes de o cliente confirmar). A multa é a mesma para os
 * DOIS planos: 20% do saldo das mensalidades restantes do compromisso inicial de 12 meses. Não cria cobrança.
 */
export async function demonstrarCancelamento(p: { assinaturaId: string; agora?: Date }): Promise<DemonstrativoCancelamento> {
  const hoje = hojeLocal(p.agora ?? new Date());
  const contrato = await prisma.contrato.findFirst({ where: { assinatura_id: p.assinaturaId }, orderBy: { ciclo_numero: "desc" } });
  if (!contrato) throw new LicencaErro("A assinatura não tem contrato.", "SEM_CONTRATO");
  const inicio = iso(contrato.inicio);
  const multa = calcularMultaRescisao({ valorMensalCentavos: contrato.valor_mensal_centavos, inicio, dataEfetiva: hoje < inicio ? inicio : hoje });
  const limiteArrependimento = somarDiasIso(inicio, DIAS_ARREPENDIMENTO);
  return {
    situacao: prazoMinimoCumprido(inicio, hoje) ? "PRAZO_MINIMO_CUMPRIDO" : "ANTES_DO_PRAZO_MINIMO",
    prazoMinimoAte: prazoMinimoAte(inicio),
    arrependimentoAte: dentroDoArrependimento(inicio, hoje) ? limiteArrependimento : null,
    multa,
  };
}

/**
 * PEDIDO DE CANCELAMENTO. Não confundir:
 *   pedido  → o cliente pede (esta função);  tratamento → a SYSGC aprova e define a data (`aprovarCancelamento`);
 *   encerramento efetivo → o estado da assinatura muda (CANCELADA) quando a data efetiva passa;
 *   recorrência → o cancelamento da assinatura no Asaas, só no tratamento (ou no Plano B depois de 12 meses).
 *
 * Regras (valem no servidor, para qualquer chamada):
 *  - ANTES de completar os 12 meses (Plano A ou B): é rescisão antecipada. O sistema calcula a multa de 20% sobre o saldo das
 *    mensalidades restantes, exige a CIÊNCIA do demonstrativo e REGISTRA o pedido como PENDENTE, sem encerrar nada, sem cancelar
 *    a recorrência e SEM criar cobrança da multa (a SYSGC a trata manualmente, fora do fluxo automático).
 *  - Direito de arrependimento (7 dias da contratação): pedido à parte, SEM multa; também fica pendente (a restituição legal é manual).
 *  - Plano B DEPOIS dos 12 meses: cancela sem multa, só as cobranças futuras, com acesso até o fim do período já pago.
 *  - Plano A: continua encerrando sozinho após as 12 parcelas (sem renovação automática); um pedido sempre fica pendente.
 * Idempotente: repetir o pedido (clique duplicado, requisições simultâneas) devolve o pedido existente, sem novo registro.
 */
export async function solicitarCancelamento(p: {
  assinaturaId: string;
  usuarioId: string | null;
  motivo: string;
  tipo?: "RESCISAO_ANTECIPADA" | "ARREPENDIMENTO";
  cienteDaMulta?: boolean;
  agora?: Date;
  api?: AsaasApi;
}): Promise<PedidoCancelamento> {
  const agora = p.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const motivo = p.motivo.trim();
  if (motivo.length < 3) throw new LicencaErro("Informe o motivo do cancelamento.", "MOTIVO_OBRIGATORIO");
  if (p.tipo !== undefined && p.tipo !== "RESCISAO_ANTECIPADA" && p.tipo !== "ARREPENDIMENTO") throw new LicencaErro("Tipo de cancelamento inválido.", "TIPO_INVALIDO");

  const r = await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId); // pedidos simultâneos se enfileiram aqui: só o primeiro grava
    const a = await tx.assinatura.findUnique({ where: { id: p.assinaturaId }, include: { contratos: { orderBy: { ciclo_numero: "desc" }, take: 1 }, cobrancas: true } });
    if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    if (["CANCELADA", "ENCERRADA"].includes(a.estado)) throw new LicencaErro("Assinatura já encerrada.", "JA_ENCERRADA");
    const contrato = a.contratos[0];
    if (!contrato) throw new LicencaErro("A assinatura não tem contrato.", "SEM_CONTRATO");

    // IDEMPOTÊNCIA: o pedido já existe → devolve o que foi registrado, sem gravar nem notificar de novo.
    if (a.cancelamento_pedido_em) {
      return {
        efetivadoEm: a.cancelamento_efetivo_em ? iso(a.cancelamento_efetivo_em) : null,
        pendente: !a.cancelamento_efetivo_em,
        tipo: (a.cancelamento_tipo ?? "APOS_PRAZO_MINIMO") as TipoCancelamento,
        multaCentavos: a.cancelamento_multa_centavos ?? 0,
        repetido: true,
        demonstrativo: (a.cancelamento_demonstrativo as unknown as DemonstrativoMulta | null) ?? null,
        subscriptionId: null as string | null,
      };
    }

    const anual = contrato.tipo === "ANUAL";
    const inicio = iso(contrato.inicio);
    const minimoCumprido = prazoMinimoCumprido(inicio, hoje);

    // 1) qual é o tipo deste pedido?
    let tipo: TipoCancelamento;
    if (p.tipo === "ARREPENDIMENTO") {
      if (!dentroDoArrependimento(inicio, hoje)) throw new LicencaErro(`O prazo do direito de arrependimento (${DIAS_ARREPENDIMENTO} dias da contratação) terminou. Você ainda pode pedir o cancelamento antecipado, com a multa de 20% calculada no demonstrativo.`, "ARREPENDIMENTO_FORA_DO_PRAZO");
      tipo = "ARREPENDIMENTO"; // direito legal: NUNCA tratado como rescisão antecipada e sem multa
    } else tipo = minimoCumprido ? "APOS_PRAZO_MINIMO" : "RESCISAO_ANTECIPADA";

    // 2) multa (só na rescisão antecipada): calculada no servidor, SEMPRE informada e nunca cobrada
    let demonstrativo: DemonstrativoMulta | null = null;
    let multa = 0;
    if (tipo === "RESCISAO_ANTECIPADA") {
      demonstrativo = calcularMultaRescisao({ valorMensalCentavos: contrato.valor_mensal_centavos, inicio, dataEfetiva: hoje < inicio ? inicio : hoje });
      multa = demonstrativo.multaCentavos;
      if (multa > 0 && p.cienteDaMulta !== true) throw new LicencaErro(MSG_CIENCIA, "CIENCIA_MULTA_OBRIGATORIA");
    }
    const registro = { cancelamento_pedido_em: agora, cancelamento_motivo: motivo, cancelamento_tipo: tipo, cancelamento_multa_centavos: multa, cancelamento_demonstrativo: (demonstrativo ?? undefined) as unknown as Prisma.InputJsonValue | undefined };
    const detalhes = { tipo, multaCentavos: multa, saldoCentavos: demonstrativo?.saldoCentavos ?? 0, parcelasRestantes: demonstrativo?.parcelasRestantes.map((x) => x.numero) ?? [], dataCalculo: hoje, cienteDaMulta: p.cienteDaMulta === true, cobrancaAutomatica: false } as const;

    // 3a) Plano B depois dos 12 meses: cancelamento imediato, sem multa (comportamento já existente)
    if (!anual && tipo === "APOS_PRAZO_MINIMO") {
      // o acesso vai até o fim do período já pago (última parcela confirmada + 1 mês), no mínimo hoje
      const pagas = a.cobrancas.filter((c) => c.status === "CONFIRMADA").sort((x, y) => y.vencimento.getTime() - x.vencimento.getTime());
      const fimPago = pagas[0] ? somarMeses(iso(pagas[0].vencimento), 1) : hoje;
      const efetivo = fimPago > hoje ? fimPago : hoje;
      await tx.assinatura.update({ where: { id: a.id }, data: { ...registro, cancelamento_efetivo_em: paraDate(efetivo) } });
      await tx.contrato.update({ where: { id: contrato.id }, data: { status: "CANCELADO" } });
      // Só as cobranças FUTURAS (a partir do fim do período já pago) são canceladas. Parcelas pagas, vencidas (dívida) e todo o
      // histórico permanecem intactos: nada é apagado, nenhum pagamento confirmado é alterado.
      await tx.cobranca.updateMany({ where: { contrato_id: contrato.id, status: { in: ["PENDENTE", "RECUSADA"] }, vencimento: { gte: paraDate(efetivo) } }, data: { status: "CANCELADA" } });
      await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "CLIENTE", acao: "CANCELAR", usuarioId: p.usuarioId, motivo, detalhes: { efetivoEm: efetivo, ...detalhes, pagas: pagas.length } });
      await criarNotificacoes(tx, { assinatura: a }, [
        { tipo: "CANCELAMENTO", chave: `canc:${a.id}`, severidade: "INFO", titulo: "Assinatura cancelada", mensagem: `Não haverá novas cobranças. O acesso segue até ${efetivo}. Seus dados ficam preservados.` },
      ]);
      return { efetivadoEm: efetivo as string | null, pendente: false, tipo, multaCentavos: 0, repetido: false, demonstrativo: null, subscriptionId: contrato.asaas_subscription_id };
    }

    // 3b) todos os demais: o pedido é só REGISTRADO e fica PENDENTE de tratamento da SYSGC. Nada é encerrado, nenhuma cobrança
    //     (da multa ou das mensalidades) é criada ou cancelada, e o Asaas não é tocado.
    await tx.assinatura.update({ where: { id: a.id }, data: registro });
    const pagas = a.cobrancas.filter((c) => c.status === "CONFIRMADA");
    const datasArrependimento = {
      contratacao: inicio,
      aceiteEm: contrato.aceite_em ? contrato.aceite_em.toISOString() : null,
      assinaturaCriadaEm: a.created_at.toISOString(),
      primeiroPagamentoEm: pagas.map((c) => c.paga_em).filter((d): d is Date => !!d).sort((x, y) => x.getTime() - y.getTime())[0]?.toISOString() ?? null,
      solicitacao: hoje,
    };
    await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "CLIENTE", acao: "CANCELAMENTO_SOLICITADO", usuarioId: p.usuarioId, motivo, detalhes: tipo === "ARREPENDIMENTO" ? { ...detalhes, datasParaAnalise: datasArrependimento, marcoInicial: MARCO_ARREPENDIMENTO.referencia, validacaoJuridica: MARCO_ARREPENDIMENTO.validacaoJuridica } : detalhes });
    // Controle administrativo (só REGISTRA; a SYSGC cobra/restitui manualmente, fora do sistema): multa pendente ou restituição pendente
    if (tipo === "RESCISAO_ANTECIPADA" && demonstrativo) {
      await registrarMultaDoPedido(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, valorCentavos: multa, dataCalculo: hoje, parcelas: demonstrativo.parcelasRestantes.map((x) => ({ numero: x.numero, vencimento: x.vencimento, valorCentavos: x.valorCentavos })), ator: { tipo: "CLIENTE", id: p.usuarioId } });
    }
    if (tipo === "ARREPENDIMENTO") {
      await abrirRestituicaoDeArrependimento(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, pagoCentavos: pagas.reduce((t, c) => t + c.valor_centavos, 0), datas: datasArrependimento, motivo, usuarioId: p.usuarioId });
    }
    const rotulo = tipo === "ARREPENDIMENTO" ? "direito de arrependimento (sem multa)" : tipo === "RESCISAO_ANTECIPADA" ? `rescisão antecipada (multa calculada: ${multa} centavos, a tratar manualmente)` : "cancelamento";
    await criarNotificacoes(tx, { assinatura: a }, [
      {
        tipo: "CANCELAMENTO",
        chave: `canc-pedido:${a.id}`,
        severidade: "INFO",
        titulo: "Pedido de cancelamento recebido",
        mensagem:
          tipo === "RESCISAO_ANTECIPADA"
            ? `Recebemos o pedido de cancelamento antecipado. A multa calculada foi de ${reaisContrato(multa)} (20% do saldo das mensalidades restantes do compromisso inicial) e será tratada pela SYSGC fora das cobranças automáticas. Seu acesso e as cobranças seguem normais até a decisão.`
            : "Recebemos o pedido. Ele será analisado pela SYSGC e você será avisado. Seu acesso e as cobranças seguem normais até a decisão.",
      },
      {
        tipo: "CANCELAMENTO_PEDIDO_PLATAFORMA",
        chave: `canc-pedido-plat:${a.id}`,
        severidade: "AVISO",
        titulo: "Pedido de cancelamento a tratar",
        mensagem: `Cliente pediu ${rotulo}. Trate no painel (aprovar com data efetiva); a multa, se houver, é cobrada MANUALMENTE, fora do fluxo automático.`,
        destino: "PLATAFORMA",
      },
    ]);
    return { efetivadoEm: null as string | null, pendente: true, tipo, multaCentavos: multa, repetido: false, demonstrativo, subscriptionId: null as string | null };
  });

  // Repassa ao Asaas FORA da transação, SÓ no cancelamento imediato do Plano B. Se falhar, o pedido continua registrado e a conciliação repassa depois.
  if (r.subscriptionId && !r.repetido) {
    try {
      await cancelarRemoto(p.api ?? criarAsaasApi(), r.subscriptionId);
    } catch {
      /* conciliação refaz */
    }
  }
  if (!r.repetido) await persistirAvaliacao(p.assinaturaId, "CLIENTE", agora);
  return { efetivadoEm: r.efetivadoEm, pendente: r.pendente, tipo: r.tipo, multaCentavos: r.multaCentavos, repetido: r.repetido, demonstrativo: r.demonstrativo };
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
    // Rescisão antecipada: recalcula a multa com a DATA EFETIVA decidida (o valor do pedido era provisório) e REGISTRA o valor para a
    // cobrança MANUAL da SYSGC. Nada é cobrado aqui: nenhuma cobrança da multa é criada no sistema nem no Asaas.
    const tipo = (a.cancelamento_tipo ?? "APOS_PRAZO_MINIMO") as TipoCancelamento;
    const multaFinal = tipo === "RESCISAO_ANTECIPADA" ? calcularMultaRescisao({ valorMensalCentavos: contrato.valor_mensal_centavos, inicio: iso(contrato.inicio), dataEfetiva: p.efetivoEm < iso(contrato.inicio) ? iso(contrato.inicio) : p.efetivoEm }) : null;
    await registrarHistorico(tx, {
      assinaturaId: a.id,
      organizacaoId: a.organizacao_id,
      tipo: "ACAO",
      origem: "ADMIN",
      acao: "CANCELAMENTO_APROVADO",
      usuarioId: p.adminId,
      motivo: p.justificativa.trim(),
      detalhes: {
        efetivoEm: p.efetivoEm,
        tipo,
        multaPedidoCentavos: a.cancelamento_multa_centavos ?? 0,
        multaFinalCentavos: multaFinal?.multaCentavos ?? 0,
        saldoFinalCentavos: multaFinal?.saldoCentavos ?? 0,
        parcelasRestantes: multaFinal?.parcelasRestantes.map((x) => x.numero) ?? [],
        cobrancaAutomatica: false,
        tratamentoDaMulta: multaFinal && multaFinal.multaCentavos > 0 ? "manual, fora do sistema (nenhuma cobrança criada)" : "não há multa",
      },
    });
    if (multaFinal) await definirValorFinalDaMulta(tx, { assinaturaId: a.id, valorFinalCentavos: multaFinal.multaCentavos, adminId: p.adminId });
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
