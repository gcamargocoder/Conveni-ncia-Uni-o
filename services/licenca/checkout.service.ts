import { Prisma } from "@prisma/client";
import type { LicencaCheckout } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { configAsaas } from "@/lib/licenca/config";
import { dadosDoCheckout, MINUTOS_EXPIRACAO_CHECKOUT } from "@/lib/licenca/checkout";
import { rotuloDoPlano } from "@/lib/licenca/contrato";
import { AsaasErro, criarAsaasApi, linkDoCheckoutValido, type AsaasApi } from "./asaas.client";
import { conciliarAssinatura } from "./conciliacao.service";
import { criarContratoComCobrancas, LicencaErro, planoContratavel, validarDadosContratacao, verificarPodeContratar, type EntradaContratacao } from "./contratacao.service";
import { criarNotificacoes, iso, paraDate, persistirAvaliacao, registrarHistorico } from "./nucleo";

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

const CARENCIA_ABANDONO_MIN = 30; // depois de expirado, espera um pouco por webhooks atrasados antes de marcar ABANDONADO
const CRIANDO_TRAVADO_MIN = 2; // "CRIANDO" há mais que isso = a requisição morreu no meio: resultado incerto
const JANELA_VINCULO_DIAS = 3; // só intenções recentes disputam uma assinatura nova do Asaas

const EM_ANDAMENTO = ["CRIANDO", "ABERTO", "INCERTO", "PAGO"] as const;
const PODE_RECEBER_ASSINATURA = ["CRIANDO", "ABERTO", "INCERTO", "PAGO", "ABANDONADO", "EXPIRADO", "CANCELADO"];

const minutos = (n: number) => n * 60_000;

export interface EntradaCheckout extends EntradaContratacao {
  /** Base pública do sistema (padrão: APP_URL). Usada nas URLs de retorno do Checkout. */
  appUrl?: string;
}
export interface ResultadoCheckout {
  checkoutId: string;
  link: string;
  expiraEm: string;
  reaproveitado: boolean;
}

function baseDoApp(appUrl?: string): string {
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

/** Intenções que ficaram sem desfecho: "CRIANDO" travada vira INCERTO; expirada (com carência) vira ABANDONADO. */
export async function encerrarCheckoutsAbandonados(c: Cliente, organizacaoId: string, agora: Date): Promise<number> {
  const travadas = await c.licencaCheckout.updateMany({
    where: { organizacao_id: organizacaoId, status: "CRIANDO", created_at: { lt: new Date(agora.getTime() - minutos(CRIANDO_TRAVADO_MIN)) } },
    data: { status: "INCERTO", motivo: "a requisição de criação não terminou; resultado incerto" },
  });
  const limite = new Date(agora.getTime() - minutos(CARENCIA_ABANDONO_MIN));
  const abandonados = await c.licencaCheckout.updateMany({
    where: { organizacao_id: organizacaoId, status: { in: ["ABERTO", "INCERTO"] }, expira_em: { lt: limite } },
    data: { status: "ABANDONADO", motivo: "checkout expirado sem pagamento" },
  });
  return travadas.count + abandonados.count;
}

export async function iniciarCheckout(e: EntradaCheckout, profundidade = 0): Promise<ResultadoCheckout> {
  const agora = e.agora ?? new Date();
  const hoje = hojeLocal(agora);
  const documento = validarDadosContratacao(e);
  const { plano, valor } = await planoContratavel(e.planoCodigo);
  const api = e.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (!api) throw new LicencaErro("Integração com o Asaas ainda não configurada neste ambiente.", "ASAAS_NAO_CONFIGURADO");
  const base = baseDoApp(e.appUrl);

  // Fase 1 (sob trava): validações, limpeza de abandonados e reserva da intenção. A chamada ao Asaas fica FORA da transação.
  const fase = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const org = await verificarPodeContratar(tx, e.organizacaoId, hoje);
    await encerrarCheckoutsAbandonados(tx, org.id, agora);
    const ativa = await tx.licencaCheckout.findFirst({ where: { organizacao_id: org.id, status: { in: [...EM_ANDAMENTO] } } });
    if (ativa) {
      if (ativa.status === "ABERTO" && ativa.link && ativa.expira_em > agora && ativa.plano_codigo === plano.codigo) return { tipo: "reaproveitar" as const, intencao: ativa };
      if (ativa.status === "ABERTO") return { tipo: "trocar" as const, intencao: ativa };
      if (ativa.status === "PAGO") throw new LicencaErro("Seu pagamento está sendo confirmado pelo Asaas. Aguarde alguns minutos e atualize a tela.", "CHECKOUT_PAGO_AGUARDANDO");
      if (ativa.status === "CRIANDO") throw new LicencaErro("Já há uma contratação sendo iniciada. Aguarde alguns instantes.", "CHECKOUT_EM_CRIACAO");
      throw new LicencaErro("Não foi possível confirmar o checkout anterior. Aguarde a expiração dele (até uma hora) para tentar de novo, ou fale com o suporte.", "CHECKOUT_INCERTO");
    }
    await tx.organizacao.update({ where: { id: org.id }, data: { nome: e.nome.trim(), documento, email_cobranca: e.email?.trim() || null } });
    const intencao = await tx.licencaCheckout.create({
      data: {
        organizacao_id: org.id,
        plano_codigo: plano.codigo,
        valor_centavos: valor,
        ancora: paraDate(hoje),
        expira_em: new Date(agora.getTime() + minutos(MINUTOS_EXPIRACAO_CHECKOUT)),
        usuario_id: e.usuarioId,
        aceite_em: agora,
        aceite_ip: e.ip?.slice(0, 64) ?? null,
      },
    });
    return { tipo: "novo" as const, intencao };
  });

  if (fase.tipo === "reaproveitar") {
    return { checkoutId: fase.intencao.id, link: fase.intencao.link!, expiraEm: fase.intencao.expira_em.toISOString(), reaproveitado: true };
  }
  if (fase.tipo === "trocar") {
    if (profundidade > 0) throw new LicencaErro("Não foi possível trocar o plano agora. Tente novamente.", "CHECKOUT_TROCA");
    await cancelarCheckoutAberto(fase.intencao, api, "plano trocado pelo cliente");
    return iniciarCheckout(e, profundidade + 1);
  }

  const intencao = fase.intencao;
  const dados = dadosDoCheckout({ intencaoId: intencao.id, planoCodigo: plano.codigo as "ANUAL" | "MENSAL", valorCentavos: valor, ancora: hoje, minutos: MINUTOS_EXPIRACAO_CHECKOUT, base, nome: e.nome.trim(), documento, email: e.email?.trim() || null });
  try {
    const criado = await api.criarCheckout(dados);
    if (!linkDoCheckoutValido(criado.link)) {
      // O checkout existe no Asaas mas o link não é utilizável: nunca vai ao navegador; cancela o checkout e libera nova tentativa.
      await api.cancelarCheckout(criado.id).catch(() => undefined);
      await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "FALHA", asaas_checkout_id: criado.id, motivo: "link de checkout inválido devolvido pelo Asaas" } });
      throw new LicencaErro("O Asaas devolveu um link de pagamento inválido. Tente novamente ou fale com o suporte.", "CHECKOUT_LINK_INVALIDO");
    }
    await prisma.licencaCheckout.update({ where: { id: intencao.id }, data: { status: "ABERTO", asaas_checkout_id: criado.id, link: criado.link } });
    await registrarHistorico(prisma, {
      organizacaoId: e.organizacaoId,
      tipo: "ACAO",
      origem: "CLIENTE",
      acao: "CHECKOUT_CRIADO",
      usuarioId: e.usuarioId,
      motivo: `${rotuloDoPlano(plano.codigo)}: checkout criado no Asaas (âncora ${hoje}, ${valor} centavos/mês). Aceite das condições registrado. Ainda NÃO é pagamento.`,
      detalhes: { intencaoId: intencao.id, plano: plano.codigo },
    });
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

async function cancelarCheckoutAberto(intencao: LicencaCheckout, api: AsaasApi, motivo: string): Promise<void> {
  if (!intencao.asaas_checkout_id) throw new LicencaErro("O checkout ainda não foi confirmado pelo Asaas. Aguarde a expiração.", "CHECKOUT_SEM_ID");
  try {
    await api.cancelarCheckout(intencao.asaas_checkout_id);
  } catch (e) {
    if (!(e instanceof AsaasErro) || e.status !== 404) throw new LicencaErro("Não foi possível cancelar o checkout no Asaas agora. Tente novamente.", "CHECKOUT_CANCELAMENTO_FALHOU");
  }
  await prisma.licencaCheckout.updateMany({ where: { id: intencao.id, status: "ABERTO" }, data: { status: "CANCELADO", motivo } });
  await registrarHistorico(prisma, { organizacaoId: intencao.organizacao_id, tipo: "ACAO", origem: "CLIENTE", acao: "CHECKOUT_CANCELADO", motivo });
}

/** O cliente desiste da contratação em andamento (o checkout é cancelado no Asaas; nada foi contratado nem cobrado). */
export async function cancelarCheckoutDoCliente(p: { organizacaoId: string; api?: AsaasApi; agora?: Date }): Promise<void> {
  const api = p.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (!api) throw new LicencaErro("Integração com o Asaas ainda não configurada neste ambiente.", "ASAAS_NAO_CONFIGURADO");
  await encerrarCheckoutsAbandonados(prisma, p.organizacaoId, p.agora ?? new Date());
  const intencao = await prisma.licencaCheckout.findFirst({ where: { organizacao_id: p.organizacaoId, status: "ABERTO" } });
  if (!intencao) throw new LicencaErro("Não há contratação em andamento para cancelar.", "SEM_CHECKOUT");
  await cancelarCheckoutAberto(intencao, api, "cancelado pelo cliente");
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
  evento: { event: string; checkout?: { id?: unknown; link?: unknown; externalReference?: unknown } },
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
    case "CHECKOUT_PAID":
      // O pagamento do checkout adianta a contratação, mas NÃO quita parcela (isso é evento de cobrança) e nunca é desfeito por evento atrasado.
      if (descartado.includes(status)) dados.status = "PAGO";
      break;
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

/**
 * Liga uma assinatura criada pelo Asaas à intenção de checkout e cria o contrato + as cobranças internas. Idempotente.
 * NAO_NOSSA = não pertence a nenhuma intenção recente (nenhuma chamada ao Asaas é feita se não há intenção pendente).
 */
export async function vincularAssinaturaDoCheckout(
  sub: AssinaturaDoEvento,
  opcoes: { api?: AsaasApi; agora?: Date } = {}
): Promise<{ resultado: "VINCULADA" | "JA_VINCULADA" | "NAO_NOSSA" | "ERRO"; detalhe: string; assinaturaId?: string }> {
  const agora = opcoes.agora ?? new Date();
  if (await prisma.contrato.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true } })) return { resultado: "JA_VINCULADA", detalhe: "assinatura já vinculada" };

  const desde = new Date(agora.getTime() - JANELA_VINCULO_DIAS * 86_400_000);
  const candidatas = await prisma.licencaCheckout.findMany({ where: { contrato_id: null, status: { in: PODE_RECEBER_ASSINATURA }, created_at: { gte: desde } } });
  if (candidatas.length === 0) return { resultado: "NAO_NOSSA", detalhe: "nenhuma contratação por checkout em andamento" };

  let intencao = (sub.externalReference && UUID.test(sub.externalReference) ? candidatas.find((c) => c.id === sub.externalReference) : undefined) ?? null;
  let valor = sub.value ?? null;
  let cliente = sub.customer ?? null;
  let ciclo = sub.cycle ?? null;
  if (!intencao) {
    // O payload não traz a ligação: pergunta ao Asaas (campo `checkoutSession` da assinatura). Falha de comunicação ⇒ ERRO (o evento pode ser reprocessado).
    const api = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
    if (!api) return { resultado: "ERRO", detalhe: "não foi possível identificar a que contratação a assinatura pertence (Asaas não configurado)" };
    try {
      const det = await api.obterAssinatura(sub.id);
      const porSessao = det.checkoutSession ? candidatas.find((c) => c.asaas_checkout_id === det.checkoutSession) : undefined;
      const porRef = det.externalReference && UUID.test(det.externalReference) ? candidatas.find((c) => c.id === det.externalReference) : undefined;
      intencao = porSessao ?? porRef ?? null;
      valor = valor ?? det.value ?? null;
      cliente = cliente ?? det.customer ?? null;
      ciclo = ciclo ?? det.cycle ?? null;
    } catch (e) {
      return { resultado: "ERRO", detalhe: e instanceof AsaasErro ? `não foi possível consultar a assinatura no Asaas: ${e.message}` : "falha ao consultar a assinatura no Asaas" };
    }
    if (!intencao) return { resultado: "NAO_NOSSA", detalhe: "assinatura de outro checkout" };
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
    await registrarHistorico(prisma, {
      organizacaoId: intencao.organizacao_id,
      tipo: "ACAO",
      origem: "WEBHOOK",
      acao: "ASSINATURA_DIVERGENTE",
      motivo: `A assinatura ${sub.id.slice(0, 12)}… tem valor/ciclo diferente do contratado (${centavos} × ${intencao.valor_centavos} centavos, ciclo ${ciclo ?? "?"}). Nenhum contrato foi criado: revisão manual.`,
    });
    return { resultado: "ERRO", detalhe: `valor ou ciclo da assinatura diferente do contratado (${centavos} × ${intencao.valor_centavos} centavos)` };
  }

  const alvo = intencao;
  const criado = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const atual = await tx.licencaCheckout.findUniqueOrThrow({ where: { id: alvo.id } });
    if (atual.contrato_id) return { jaTinha: true as const };
    if (await tx.contrato.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true } })) return { jaTinha: true as const };
    const vigente = await tx.assinatura.findFirst({ where: { organizacao_id: atual.organizacao_id, estado: { notIn: ["CANCELADA", "ENCERRADA"] } } });
    if (vigente) throw new LicencaErro("Já existe uma assinatura vigente para esta organização; a assinatura do Checkout precisa de revisão manual.", "JA_ASSINANTE");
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
  if (criado.jaTinha) return { resultado: "JA_VINCULADA", detalhe: "contratação já concluída" };

  // Traz as cobranças geradas pelo Asaas (links, vencimentos reais) e aplica o limite de 12 do Plano A. Falha não é erro.
  const apiConc = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (apiConc) await conciliarAssinatura(criado.assinaturaId, apiConc, agora).catch(() => undefined);
  await persistirAvaliacao(criado.assinaturaId, "WEBHOOK", agora);
  return { resultado: "VINCULADA", detalhe: "contrato criado a partir do checkout", assinaturaId: criado.assinaturaId };
}

/** Existe contratação por checkout que ainda pode receber uma assinatura? (evita chamar o Asaas por assinaturas alheias) */
export async function haCheckoutPendente(agora: Date = new Date()): Promise<boolean> {
  const desde = new Date(agora.getTime() - JANELA_VINCULO_DIAS * 86_400_000);
  return (await prisma.licencaCheckout.count({ where: { contrato_id: null, status: { in: PODE_RECEBER_ASSINATURA }, created_at: { gte: desde } } })) > 0;
}

export async function checkoutEmAndamento(organizacaoId: string, agora: Date = new Date()) {
  await encerrarCheckoutsAbandonados(prisma, organizacaoId, agora);
  return prisma.licencaCheckout.findFirst({ where: { organizacao_id: organizacaoId, status: { in: [...EM_ANDAMENTO] } }, orderBy: { created_at: "desc" } });
}
