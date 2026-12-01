import { instanteLocal } from "@/lib/utils/fuso";
import type { StatusCobranca } from "./politica";

/**
 * Contrato do webhook do Asaas (docs.asaas.com, lida em 2026-11-28). Nada aqui é presumido:
 *  - cabeçalho de autenticação: `asaas-access-token` (o valor é o `authToken` definido por nós ao criar o webhook);
 *  - corpo: { id, event, dateCreated, account, payment | subscription | checkout };
 *  - entrega "pelo menos uma vez": o mesmo `id` pode chegar repetido, atrasado ou fora de ordem;
 *  - responder HTTP 200 após persistir (o processamento não pode atrasar a resposta).
 * Status de cobrança do Asaas: PENDING, RECEIVED, CONFIRMED, OVERDUE, REFUNDED, RECEIVED_IN_CASH, REFUND_REQUESTED,
 * REFUND_IN_PROGRESS, CHARGEBACK_REQUESTED, CHARGEBACK_DISPUTE, AWAITING_CHARGEBACK_REVERSAL, DUNNING_REQUESTED,
 * DUNNING_RECEIVED, AWAITING_RISK_ANALYSIS. Cartão: PAYMENT_CONFIRMED (saldo ainda não disponível);
 * PIX/boleto: PAYMENT_RECEIVED. Os dois significam pagamento efetuado.
 */

export const CABECALHO_TOKEN_WEBHOOK = "asaas-access-token";

/** Status do Asaas em que o dinheiro foi efetivamente pago (confirmação válida). */
const STATUS_PAGO = new Set(["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"]);
/** Status que desfazem um pagamento (estorno/contestação). */
const STATUS_REVERTIDO = new Set(["REFUNDED", "CHARGEBACK_REQUESTED", "CHARGEBACK_DISPUTE", "AWAITING_CHARGEBACK_REVERSAL"]);

export interface PagamentoAsaas {
  id?: unknown;
  subscription?: unknown;
  status?: unknown;
  value?: unknown;
  dueDate?: unknown;
  invoiceUrl?: unknown;
  paymentDate?: unknown;
  confirmedDate?: unknown;
  billingType?: unknown;
}

export interface EventoAsaasBruto {
  id: string;
  event: string;
  dateCreated?: string;
  payment?: PagamentoAsaas;
  subscription?: { id?: unknown; status?: unknown; deleted?: unknown; customer?: unknown; value?: unknown; cycle?: unknown; externalReference?: unknown };
  checkout?: { id?: unknown; status?: unknown; link?: unknown; externalReference?: unknown };
}

export type ResultadoValidacao = { ok: true; evento: EventoAsaasBruto } | { ok: false; motivo: string };

/** Valida só a FORMA do corpo (campos desconhecidos são ignorados: a API pode acrescentar campos). */
export function validarCorpoWebhook(corpo: unknown): ResultadoValidacao {
  if (typeof corpo !== "object" || corpo === null || Array.isArray(corpo)) return { ok: false, motivo: "corpo não é um objeto" };
  const c = corpo as Record<string, unknown>;
  if (typeof c.id !== "string" || c.id.length === 0 || c.id.length > 200) return { ok: false, motivo: "id do evento ausente ou inválido" };
  if (typeof c.event !== "string" || !/^[A-Z0-9_]{3,80}$/.test(c.event)) return { ok: false, motivo: "tipo do evento ausente ou inválido" };
  if (c.payment !== undefined && (typeof c.payment !== "object" || c.payment === null)) return { ok: false, motivo: "payment inválido" };
  return { ok: true, evento: c as unknown as EventoAsaasBruto };
}

/** `dateCreated` do Asaas ("yyyy-MM-dd HH:mm:ss", horário de Brasília) → instante. Inválido → null. */
export function instanteDoEvento(dateCreated: unknown): Date | null {
  if (typeof dateCreated !== "string") return null;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(dateCreated);
  if (!m) return null;
  try {
    const d = instanteLocal(m[1], m[2].length === 5 ? `${m[2]}:00` : m[2]);
    return Number.isNaN(d.getTime()) ? null : d;
  } catch {
    return null;
  }
}

export type AcaoCobranca =
  | { tipo: "STATUS"; status: StatusCobranca }
  | { tipo: "SO_ATUALIZAR" } // guarda asaas_status/fatura; não muda o status interno
  | { tipo: "IGNORAR"; motivo: string };

/**
 * O que um evento de COBRANÇA faz com a cobrança interna. O estado interno só vira CONFIRMADA quando o `status` do
 * próprio pagamento (não só o nome do evento) é de pagamento efetuado.
 */
export function acaoDoEventoDeCobranca(evento: string, statusAsaas: unknown): AcaoCobranca {
  const st = typeof statusAsaas === "string" ? statusAsaas : "";
  switch (evento) {
    case "PAYMENT_CONFIRMED":
    case "PAYMENT_RECEIVED":
      return STATUS_PAGO.has(st) ? { tipo: "STATUS", status: "CONFIRMADA" } : { tipo: "IGNORAR", motivo: `evento de pagamento com status "${st || "?"}" (não é pagamento efetuado)` };
    case "PAYMENT_REFUNDED":
    case "PAYMENT_CHARGEBACK_REQUESTED":
      return { tipo: "STATUS", status: "ESTORNADA" };
    case "PAYMENT_CREDIT_CARD_CAPTURE_REFUSED":
    case "PAYMENT_REPROVED_BY_RISK_ANALYSIS":
      return { tipo: "STATUS", status: "RECUSADA" };
    case "PAYMENT_DELETED":
      return { tipo: "STATUS", status: "CANCELADA" };
    case "PAYMENT_RESTORED":
    case "PAYMENT_RECEIVED_IN_CASH_UNDONE":
      return { tipo: "STATUS", status: "PENDENTE" };
    case "PAYMENT_CREATED":
    case "PAYMENT_UPDATED":
    case "PAYMENT_OVERDUE":
    case "PAYMENT_AUTHORIZED":
    case "PAYMENT_APPROVED_BY_RISK_ANALYSIS":
    case "PAYMENT_AWAITING_RISK_ANALYSIS":
      return { tipo: "SO_ATUALIZAR" };
    default:
      return { tipo: "IGNORAR", motivo: "evento sem efeito sobre o licenciamento" };
  }
}

/** Mapeia o `status` de um pagamento consultado na API (conciliação) para o status interno. */
export function statusInternoDoPagamento(statusAsaas: unknown): StatusCobranca | null {
  const st = typeof statusAsaas === "string" ? statusAsaas : "";
  if (STATUS_PAGO.has(st)) return "CONFIRMADA";
  if (STATUS_REVERTIDO.has(st)) return "ESTORNADA";
  if (st === "PENDING" || st === "OVERDUE" || st === "AWAITING_RISK_ANALYSIS") return "PENDENTE";
  return null; // desconhecido: não altera nada
}

export const centavosDoValor = (valor: unknown): number | null =>
  typeof valor === "number" && Number.isFinite(valor) && valor > 0 ? Math.round(valor * 100) : null;
