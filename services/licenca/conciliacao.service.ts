import { prisma } from "../prisma/client";
import { acaoDoEventoDeCobranca, statusInternoDoPagamento } from "@/lib/licenca/asaas-eventos";
import { AsaasErro, criarAsaasApi, type AsaasApi, type PagamentoAsaasApi } from "./asaas.client";
import { aplicarPagamento, lerPagamento } from "./pagamentos";
import { persistirAvaliacao, registrarHistorico } from "./nucleo";
import { aplicavel, garantirLimiteDoContrato, INTERVALO_REVERIFICACAO_LIMITE_MS, type StatusLimite } from "./limite-asaas.service";
import { regularizarInterrupcao, registrarInterrupcao } from "./regularizacao.service";

/**
 * Conciliação: consulta o Asaas (GET /subscriptions/{id}/payments) e alinha as cobranças internas, recuperando
 * notificações perdidas. Regras de segurança:
 *  - falha de comunicação NUNCA altera estado nem vira inadimplência (só deixa de contar como "verificação recente");
 *  - só o sucesso registra `conciliada_ok_em`;
 *  - contratos cancelados não são "ressuscitados";
 *  - cobrança além do limite do contrato anual faz a assinatura remota ser cancelada (nunca cobrar a 13ª parcela);
 *  - assinatura removida/inativada no Asaas sem cancelamento nosso abre o prazo de regularização de 7 dias; se voltar a ficar ativa, regulariza;
 *  - o limite de 12 cobranças do Plano A (maxPayments) é verificado/corrigido enquanto não estiver confirmado.
 */

export interface ResultadoConciliacao {
  ok: boolean;
  aplicados: number;
  erro?: string;
  transitorio?: boolean;
}

export async function conciliarAssinatura(assinaturaId: string, api: AsaasApi = criarAsaasApi(), agora: Date = new Date()): Promise<ResultadoConciliacao> {
  await prisma.assinatura.update({ where: { id: assinaturaId }, data: { conciliacao_tentada_em: agora } }).catch(() => undefined);
  const assinatura = await prisma.assinatura.findUnique({ where: { id: assinaturaId }, include: { contratos: true } });
  if (!assinatura) return { ok: false, aplicados: 0, erro: "assinatura inexistente" };

  let aplicados = 0;
  try {
    for (const contrato of assinatura.contratos) {
      if (!contrato.asaas_subscription_id) continue;

      // Cancelamento pedido mas ainda não repassado ao Asaas (ex.: estava fora do ar): repassa agora.
      if (contrato.status === "CANCELADO") {
        if (assinatura.cancelamento_pedido_em) await cancelarRemoto(api, contrato.asaas_subscription_id);
        continue;
      }

      const remotos = (await api.listarCobrancasDaAssinatura(contrato.asaas_subscription_id)).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      let uteis: PagamentoAsaasApi[] = remotos;
      if (contrato.parcelas_previstas !== null && remotos.length > contrato.parcelas_previstas) {
        uteis = remotos.slice(0, contrato.parcelas_previstas);
        await cancelarRemoto(api, contrato.asaas_subscription_id);
        await registrarHistorico(prisma, {
          assinaturaId,
          organizacaoId: assinatura.organizacao_id,
          tipo: "ACAO",
          origem: "CONCILIACAO",
          acao: "EXCEDENTE_CANCELADO",
          motivo: `O Asaas listou ${remotos.length} cobranças para um contrato de ${contrato.parcelas_previstas}; a assinatura remota foi cancelada`,
        });
      }
      for (const remoto of uteis) {
        const pag = lerPagamento({ ...remoto, subscription: remoto.subscription ?? contrato.asaas_subscription_id });
        if (!pag) continue;
        const interno = statusInternoDoPagamento(pag.status);
        const r = await aplicarPagamento(pag, interno ? { tipo: "STATUS", status: interno } : { tipo: "SO_ATUALIZAR" }, agora);
        if (r.resultado === "APLICADO") aplicados++;
      }
      await verificarRecorrenciaRemota(api, contrato, agora);
      await verificarLimiteSeNecessario(api, contrato, agora);
    }
  } catch (e) {
    const erro = e instanceof AsaasErro ? e : null;
    if (erro && !erro.transitorio) {
      await registrarHistorico(prisma, { assinaturaId, organizacaoId: assinatura.organizacao_id, tipo: "ACAO", origem: "CONCILIACAO", acao: "CONCILIACAO_RECUSADA", motivo: erro.message.slice(0, 300) });
    }
    return { ok: false, aplicados, erro: (e as Error).message, transitorio: erro?.transitorio ?? true };
  }

  await prisma.assinatura.update({ where: { id: assinaturaId }, data: { conciliada_ok_em: agora } });
  await persistirAvaliacao(assinaturaId, "CONCILIACAO", agora);
  return { ok: true, aplicados };
}

/** Falha aqui NUNCA derruba a conciliação (é uma verificação extra, repetida na próxima). */
async function verificarRecorrenciaRemota(api: AsaasApi, contrato: { id: string; asaas_subscription_id: string | null }, agora: Date): Promise<void> {
  const subscriptionId = contrato.asaas_subscription_id;
  if (!subscriptionId) return;
  try {
    const det = await api.obterAssinatura(subscriptionId);
    if (det.deleted === true || det.status === "INACTIVE") {
      await registrarInterrupcao({ subscriptionId, origem: "CONCILIACAO", evento: det.deleted === true ? "SUBSCRIPTION_DELETED (conciliação)" : "SUBSCRIPTION_INACTIVATED (conciliação)", instante: agora, agora });
    } else if (det.status === "ACTIVE") {
      await prisma.$transaction((tx) => regularizarInterrupcao(tx, { contratoId: contrato.id, motivo: "a assinatura voltou a ficar ativa no Asaas", agora }));
    }
  } catch {
    /* a próxima conciliação tenta de novo */
  }
}

async function verificarLimiteSeNecessario(api: AsaasApi, contrato: Parameters<typeof aplicavel>[0] & { id: string; limite_asaas_status: string; limite_asaas_verificado_em: Date | null }, agora: Date): Promise<void> {
  if (!aplicavel(contrato)) return;
  if (!(["PENDENTE", "NAO_CONFIRMADO"] as StatusLimite[]).includes(contrato.limite_asaas_status as StatusLimite)) return;
  if (contrato.limite_asaas_verificado_em && agora.getTime() - contrato.limite_asaas_verificado_em.getTime() < INTERVALO_REVERIFICACAO_LIMITE_MS) return;
  await garantirLimiteDoContrato(contrato.id, { api, agora }).catch(() => undefined);
}

async function cancelarRemoto(api: AsaasApi, subscriptionId: string): Promise<void> {
  // Marca ANTES de cancelar: o eco SUBSCRIPTION_DELETED do Asaas não pode ser tratado como interrupção da recorrência.
  await prisma.contrato.updateMany({ where: { asaas_subscription_id: subscriptionId, asaas_encerrada_por_nos_em: null }, data: { asaas_encerrada_por_nos_em: new Date() } });
  try {
    await api.cancelarAssinatura(subscriptionId);
  } catch (e) {
    // 404 = já não existe lá: o objetivo está cumprido.
    if (!(e instanceof AsaasErro) || e.status !== 404) throw e;
  }
}

export { cancelarRemoto };
export { acaoDoEventoDeCobranca };
