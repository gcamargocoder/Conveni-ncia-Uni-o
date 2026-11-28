import { createHash, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { tokenDoWebhook } from "@/lib/licenca/config";
import { acaoDoEventoDeCobranca, instanteDoEvento, validarCorpoWebhook, type EventoAsaasBruto } from "@/lib/licenca/asaas-eventos";
import { aplicarPagamento, lerPagamento } from "./pagamentos";
import { persistirAvaliacao, registrarHistorico } from "./nucleo";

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

export async function receberWebhook(tokenRecebido: string | null, corpoBruto: string): Promise<RespostaWebhook> {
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
        await processarEventoGravado(existente.id);
        return { http: 200, status: "processado" };
      }
      return { http: 200, status: "duplicado" };
    }
    // Não conseguimos gravar: 500 faz o Asaas reenviar (nada se perde).
    console.error("[licenca] falha ao gravar evento do Asaas");
    return { http: 500, erro: "falha ao gravar o evento" };
  }

  const status = await processarEventoGravado(id);
  return { http: 200, status: status === "IGNORADO" ? "ignorado" : status === "ERRO" ? "erro_registrado" : "processado" };
}

/** Processa (ou reprocessa) um evento JÁ gravado. Reprocessar é seguro: a aplicação é idempotente. */
export async function processarEventoGravado(eventoId: string): Promise<"PROCESSADO" | "IGNORADO" | "ERRO"> {
  const gravado = await prisma.eventoAsaas.findUnique({ where: { id: eventoId } });
  if (!gravado) return "ERRO";
  const v = validarCorpoWebhook(gravado.payload);
  let status: "PROCESSADO" | "IGNORADO" | "ERRO" = "PROCESSADO";
  let erro: string | null = null;

  try {
    if (!v.ok) throw new Error(v.motivo);
    const r = await tratarEvento(v.evento, gravado.ocorrido_em ?? gravado.recebido_em);
    status = r.status;
    erro = r.detalhe;
  } catch (e) {
    status = "ERRO";
    erro = (e as Error).message.slice(0, 500);
  }
  await prisma.eventoAsaas.update({
    where: { id: eventoId },
    data: { status, erro, tentativas: { increment: 1 }, processado_em: status === "ERRO" ? null : new Date() },
  });
  return status;
}

async function tratarEvento(evento: EventoAsaasBruto, instante: Date): Promise<{ status: "PROCESSADO" | "IGNORADO" | "ERRO"; detalhe: string | null }> {
  if (evento.event.startsWith("PAYMENT_")) {
    const pag = lerPagamento(evento.payment);
    if (!pag) return { status: "ERRO", detalhe: "evento de cobrança sem o objeto payment válido" };
    const acao = acaoDoEventoDeCobranca(evento.event, pag.status);
    const r = await aplicarPagamento(pag, acao, instante);
    if (r.assinaturaId) await persistirAvaliacao(r.assinaturaId, "WEBHOOK");
    if (r.resultado === "ERRO") return { status: "ERRO", detalhe: r.detalhe };
    return { status: r.resultado === "IGNORADO" ? "IGNORADO" : "PROCESSADO", detalhe: r.detalhe };
  }

  if (evento.event === "SUBSCRIPTION_DELETED" || evento.event === "SUBSCRIPTION_INACTIVATED") {
    const subId = typeof evento.subscription?.id === "string" ? evento.subscription.id : null;
    const contrato = subId ? await prisma.contrato.findUnique({ where: { asaas_subscription_id: subId }, include: { assinatura: true } }) : null;
    if (!contrato) return { status: "IGNORADO", detalhe: "assinatura que não é nossa" };
    // Encerrada no Asaas: nenhuma cobrança futura será gerada. Não muda o acesso; sinaliza ao administrador.
    await registrarHistorico(prisma, {
      assinaturaId: contrato.assinatura_id,
      organizacaoId: contrato.assinatura.organizacao_id,
      tipo: "ACAO",
      origem: "WEBHOOK",
      acao: "ASSINATURA_ENCERRADA_NO_ASAAS",
      motivo: `${evento.event}: o Asaas não gerará novas cobranças para este contrato`,
    });
    return { status: "PROCESSADO", detalhe: null };
  }

  return { status: "IGNORADO", detalhe: "evento sem efeito sobre o licenciamento" };
}
