import { createHash, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { tokenDoWebhook } from "@/lib/licenca/config";
import { acaoDoEventoDeCobranca, instanteDoEvento, validarCorpoWebhook, type EventoAsaasBruto } from "@/lib/licenca/asaas-eventos";
import { aplicarPagamento, lerPagamento } from "./pagamentos";
import { persistirAvaliacao, registrarHistorico } from "./nucleo";
import { haCheckoutPendente, tratarEventoDeCheckout, vincularAssinaturaDoCheckout } from "./checkout.service";
import { registrarInterrupcao } from "./regularizacao.service";
import type { AsaasApi } from "./asaas.client";
import { logLicenca } from "@/lib/licenca/log";

/** Dependências injetáveis (testes): o cliente do Asaas usado para resolver a que contratação uma assinatura pertence. */
export interface OpcoesWebhook {
  api?: AsaasApi;
}

/**
 * Webhook do Asaas. Fluxo: autentica (token em tempo constante) → valida a forma → PERSISTE o evento (UNIQUE no id do
 * Asaas = idempotência) → processa. O corpo bruto nunca é confiado: o efeito sobre a cobrança só acontece por
 * `aplicarPagamento`. Quem chama devolve HTTP 200 quando o evento ficou gravado (o Asaas reenvia em qualquer outro caso).
 */

export type RespostaWebhook =
  | { http: 200; status: "processado" | "duplicado" | "ignorado" | "erro_registrado" }
  | { http: 400; erro: string }
  | { http: 401; erro: string }
  | { http: 500; erro: string }
  | { http: 503; erro: string };

export const LIMITE_CORPO = 1_000_000;

function tokenConfere(recebido: string | null, esperado: string): boolean {
  if (!recebido) return false;
  // Comparação em tempo constante sobre hashes de mesmo tamanho (não vaza comprimento nem conteúdo).
  const a = createHash("sha256").update(recebido).digest();
  const b = createHash("sha256").update(esperado).digest();
  return timingSafeEqual(a, b);
}

/**
 * Autenticação ANTES de qualquer leitura do corpo: devolve a resposta de recusa, ou null se o token confere.
 * Sem token configurado o endpoint não aceita NADA (fechado por padrão).
 */
export function autenticarWebhook(tokenRecebido: string | null): RespostaWebhook | null {
  const esperado = tokenDoWebhook();
  if (!esperado) return { http: 503, erro: "webhook não configurado" };
  if (!tokenConfere(tokenRecebido, esperado)) return { http: 401, erro: "não autorizado" };
  return null;
}

export async function receberWebhook(tokenRecebido: string | null, corpoBruto: string, opcoes: OpcoesWebhook = {}): Promise<RespostaWebhook> {
  const negado = autenticarWebhook(tokenRecebido);
  if (negado) return negado;
  if (corpoBruto.length === 0 || corpoBruto.length > LIMITE_CORPO) return { http: 400, erro: "corpo inválido" };

  let json: unknown;
  try {
    json = JSON.parse(corpoBruto);
  } catch {
    return { http: 400, erro: "JSON inválido" };
  }
  const v = validarCorpoWebhook(json);
  if (!v.ok) return { http: 400, erro: v.motivo };
  const evento = v.evento;

  const recurso = evento.payment?.id ?? evento.subscription?.id ?? evento.checkout?.id;
  let id: string;
  try {
    const criado = await prisma.eventoAsaas.create({
      data: {
        asaas_event_id: evento.id,
        tipo: evento.event,
        recurso_id: typeof recurso === "string" ? recurso : null,
        payload: json as Prisma.InputJsonValue,
        ocorrido_em: instanteDoEvento(evento.dateCreated),
      },
      select: { id: true },
    });
    id = criado.id;
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      // Duplicado: já gravado. Se ficou pela metade (RECEBIDO/ERRO), tenta processar de novo; senão só confirma.
      const existente = await prisma.eventoAsaas.findUnique({ where: { asaas_event_id: evento.id } });
      if (existente && (existente.status === "RECEBIDO" || existente.status === "ERRO")) {
        await processarEventoGravado(existente.id, opcoes);
        return { http: 200, status: "processado" };
      }
      return { http: 200, status: "duplicado" };
    }
    // Não conseguimos gravar: 500 faz o Asaas reenviar (nada se perde).
    console.error("[licenca] falha ao gravar evento do Asaas");
    return { http: 500, erro: "falha ao gravar o evento" };
  }

  const status = await processarEventoGravado(id, opcoes);
  return { http: 200, status: status === "IGNORADO" ? "ignorado" : status === "ERRO" ? "erro_registrado" : "processado" };
}

/**
 * Reprocessa eventos que terminaram em ERRO (ex.: o Asaas estava fora do ar quando precisamos resolver a que contratação uma assinatura
 * pertence). O Asaas só reenvia quando NÃO recebe 200; como respondemos 200 após gravar, a retomada é nossa. Seguro: tudo é idempotente.
 */
export async function reprocessarEventosComErro(opcoes: OpcoesWebhook & { limite?: number; agora?: Date } = {}): Promise<number> {
  // Também retoma eventos que ficaram "RECEBIDO" (o processo morreu depois de gravar e antes de processar) há mais de 10 minutos.
  const paradoDesde = new Date((opcoes.agora ?? new Date()).getTime() - 10 * 60_000);
  const eventos = await prisma.eventoAsaas.findMany({
    where: {
      tentativas: { lt: 20 },
      OR: [{ status: "ERRO" }, { status: "RECEBIDO", recebido_em: { lt: paradoDesde } }],
      AND: [{ OR: [{ tipo: { startsWith: "CHECKOUT_" } }, { tipo: { startsWith: "SUBSCRIPTION_" } }, { tipo: { startsWith: "PAYMENT_" } }] }],
    },
    orderBy: { recebido_em: "asc" },
    take: opcoes.limite ?? 20,
    select: { id: true },
  });
  let ok = 0;
  for (const e of eventos) if ((await processarEventoGravado(e.id, opcoes)) !== "ERRO") ok++;
  return ok;
}

/** Processa (ou reprocessa) um evento JÁ gravado. Reprocessar é seguro: a aplicação é idempotente. */
export async function processarEventoGravado(eventoId: string, opcoes: OpcoesWebhook = {}): Promise<"PROCESSADO" | "IGNORADO" | "ERRO"> {
  const gravado = await prisma.eventoAsaas.findUnique({ where: { id: eventoId } });
  if (!gravado) return "ERRO";
  const v = validarCorpoWebhook(gravado.payload);
  let status: "PROCESSADO" | "IGNORADO" | "ERRO" = "PROCESSADO";
  let erro: string | null = null;

  try {
    if (!v.ok) throw new Error(v.motivo);
    const r = await tratarEvento(v.evento, gravado.ocorrido_em ?? gravado.recebido_em, opcoes);
    status = r.status;
    erro = r.detalhe;
  } catch (e) {
    status = "ERRO";
    erro = (e as Error).message.slice(0, 500);
  }
  const atualizado = await prisma.eventoAsaas.update({
    where: { id: eventoId },
    data: { status, erro, tentativas: { increment: 1 }, processado_em: status === "ERRO" ? null : new Date() },
    select: { tentativas: true },
  });
  // Log estruturado, correlacionado pelo id do evento do Asaas e pelo recurso (sem payload, sem dados pessoais).
  logLicenca(status === "ERRO" ? "warn" : "info", "webhook_asaas_processado", { eventoId: gravado.asaas_event_id, eventoTipo: gravado.tipo, status, tentativas: atualizado.tentativas, ...(gravado.tipo.startsWith("PAYMENT_") ? { paymentId: gravado.recurso_id } : gravado.tipo.startsWith("SUBSCRIPTION_") ? { subscriptionId: gravado.recurso_id } : { checkoutId: gravado.recurso_id }) });
  return status;
}

async function tratarEvento(evento: EventoAsaasBruto, instante: Date, opcoes: OpcoesWebhook): Promise<{ status: "PROCESSADO" | "IGNORADO" | "ERRO"; detalhe: string | null }> {
  if (evento.event.startsWith("CHECKOUT_")) {
    const r = await tratarEventoDeCheckout(evento, instante, opcoes);
    return { status: r.status, detalhe: r.detalhe };
  }

  if (evento.event === "SUBSCRIPTION_CREATED") {
    const s = evento.subscription;
    const id = typeof s?.id === "string" ? s.id : null;
    if (!id) return { status: "ERRO", detalhe: "SUBSCRIPTION_CREATED sem id da assinatura" };
    const r = await vincularAssinaturaDoCheckout(
      { id, customer: typeof s?.customer === "string" ? s.customer : null, value: typeof s?.value === "number" ? s.value : null, cycle: typeof s?.cycle === "string" ? s.cycle : null, externalReference: typeof s?.externalReference === "string" ? s.externalReference : null },
      { api: opcoes.api, agora: instante, eventoId: evento.id, eventoTipo: evento.event }
    );
    if (r.resultado === "ERRO") return { status: "ERRO", detalhe: r.detalhe };
    // PENDENCIA = assinatura de Checkout nosso que não vira contrato sozinha: fica registrada para o suporte (evento tratado, nada perdido)
    return { status: r.resultado === "VINCULADA" || r.resultado === "PENDENCIA" ? "PROCESSADO" : "IGNORADO", detalhe: r.detalhe };
  }

  if (evento.event.startsWith("PAYMENT_")) {
    const pag = lerPagamento(evento.payment);
    if (!pag) return { status: "ERRO", detalhe: "evento de cobrança sem o objeto payment válido" };
    // Cobrança de uma assinatura que ainda não está ligada a contrato: se há contratação por Checkout pendente, a ligação vem primeiro
    // (o evento de cobrança pode chegar ANTES do SUBSCRIPTION_CREATED). Sem como resolver ⇒ ERRO (reprocessável), nunca "não é nossa" por engano.
    if (pag.subscription && (await haCheckoutPendente()) && !(await prisma.contrato.findUnique({ where: { asaas_subscription_id: pag.subscription }, select: { id: true } }))) {
      const v2 = await vincularAssinaturaDoCheckout(
        { id: pag.subscription },
        { api: opcoes.api, agora: instante, eventoId: evento.id, eventoTipo: evento.event, cobranca: { id: pag.id, status: pag.status, valorCentavos: pag.value === null ? null : Math.round(pag.value * 100), evento: evento.event } }
      );
      if (v2.resultado === "ERRO") return { status: "ERRO", detalhe: v2.detalhe };
      // A cobrança é de uma assinatura em pendência de conciliação: foi associada à pendência; NÃO toca parcela, contrato nem acesso.
      if (v2.resultado === "PENDENCIA") return { status: "PROCESSADO", detalhe: v2.detalhe };
    }
    const acao = acaoDoEventoDeCobranca(evento.event, pag.status);
    const r = await aplicarPagamento(pag, acao, instante);
    if (r.assinaturaId) await persistirAvaliacao(r.assinaturaId, "WEBHOOK");
    if (r.resultado === "ERRO") return { status: "ERRO", detalhe: r.detalhe };
    return { status: r.resultado === "IGNORADO" ? "IGNORADO" : "PROCESSADO", detalhe: r.detalhe };
  }

  if (evento.event === "SUBSCRIPTION_DELETED" || evento.event === "SUBSCRIPTION_INACTIVATED") {
    const subId = typeof evento.subscription?.id === "string" ? evento.subscription.id : null;
    const contrato = subId ? await prisma.contrato.findUnique({ where: { asaas_subscription_id: subId }, include: { assinatura: true } }) : null;
    if (!contrato) {
      // Assinatura que o contrato já teve e que foi substituída por uma regularização: o eco tardio não reabre interrupção nenhuma.
      const antiga = subId ? await prisma.contratoAssinaturaAsaas.findUnique({ where: { asaas_subscription_id: subId }, select: { estado: true } }) : null;
      return { status: "IGNORADO", detalhe: antiga?.estado === "SUBSTITUIDA" ? "assinatura anterior já substituída por regularização" : "assinatura que não é nossa" };
    }
    // Encerrada no Asaas: nenhuma cobrança futura será gerada. Não suspende na hora e não quita nem cancela nada; o histórico registra o
    // evento e, se o encerramento NÃO foi nosso, começa o prazo de regularização de 7 dias corridos (avisos diários e suspensão ao fim).
    // Idempotente: um evento repetido (ou DELETED seguido de INACTIVATED) não duplica o histórico nem a interrupção.
    // (trava por assinatura+tipo de evento: eventos simultâneos não passam juntos pela verificação)
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`encerrada:${subId}:${evento.event}`}, 0))`;
      const jaRegistrado = await tx.licencaHistorico.count({ where: { assinatura_id: contrato.assinatura_id, acao: "ASSINATURA_ENCERRADA_NO_ASAAS", motivo: { startsWith: `${evento.event}:` }, detalhes: { path: ["asaasSubscriptionId"], equals: subId as string } } });
      if (jaRegistrado > 0) return;
      await registrarHistorico(tx, {
        assinaturaId: contrato.assinatura_id,
        organizacaoId: contrato.assinatura.organizacao_id,
        tipo: "ACAO",
        origem: "WEBHOOK",
        acao: "ASSINATURA_ENCERRADA_NO_ASAAS",
        motivo: `${evento.event}: o Asaas não gerará novas cobranças para este contrato`,
        detalhes: { asaasSubscriptionId: subId as string },
      });
    });
    const r = await registrarInterrupcao({ subscriptionId: subId as string, origem: "WEBHOOK", evento: evento.event, instante });
    return { status: "PROCESSADO", detalhe: r.resultado === "ABERTA" ? r.detalhe : r.resultado === "JA_EXISTIA" ? null : `sem prazo de regularização: ${r.detalhe}` };
  }

  return { status: "IGNORADO", detalhe: "evento sem efeito sobre o licenciamento" };
}
