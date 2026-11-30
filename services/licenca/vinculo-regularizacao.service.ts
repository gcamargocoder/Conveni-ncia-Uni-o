import type { LicencaCheckout } from "@prisma/client";
import { prisma } from "../prisma/client";
import { configAsaas } from "@/lib/licenca/config";
import { criarAsaasApi, type AsaasApi } from "./asaas.client";
import { conciliarAssinatura } from "./conciliacao.service";
import { garantirLimiteDoContrato } from "./limite-asaas.service";
import { criarNotificacoes, persistirAvaliacao, registrarHistorico, travarAssinatura } from "./nucleo";

/**
 * LIGAÇÃO DA ASSINATURA NOVA (criada por um Checkout de REGULARIZAÇÃO) AO CONTRATO EXISTENTE. Nunca cria contrato, assinatura nossa
 * nem parcela: a recorrência nova passa a cobrar as parcelas que o contrato JÁ tem e que ainda não foram pagas.
 *
 * A identificação da assinatura é feita pelo chamador (`vincularAssinaturaDoCheckout`) pelo `checkoutSession`, nunca por CPF, valor ou
 * horário. Aqui valem as travas de segurança:
 *  - o Checkout tem de apontar um contrato e uma interrupção reais, e a interrupção tem de ser da assinatura do Asaas que HOJE é a viva
 *    do contrato (assim duas regularizações simultâneas, ou uma tardia, não trocam a recorrência duas vezes);
 *  - o cliente da assinatura nova tem de ser o cliente do Asaas já ligado à assinatura (nunca um cadastro novo/diferente);
 *  - valor e ciclo já foram conferidos com o que o servidor decidiu;
 *  - contrato cancelado/encerrado ou cancelamento pedido ⇒ nada é ligado (revisão manual).
 * O histórico guarda a assinatura anterior e os ids das cobranças remotas que ela tinha (que o Asaas removeu): nada se perde. As parcelas
 * continuam as mesmas (número, valor, vencimento original e dívida); só ficam sem o id da cobrança morta, para receberem a nova.
 */

export type ResultadoVinculoRegularizacao = { resultado: "VINCULADA" | "JA_VINCULADA" | "ERRO"; detalhe: string; assinaturaId?: string };

export async function vincularRegularizacao(
  intencao: LicencaCheckout,
  sub: { id: string; customer: string | null },
  opcoes: { api?: AsaasApi; agora?: Date } = {}
): Promise<ResultadoVinculoRegularizacao> {
  const agora = opcoes.agora ?? new Date();
  const r = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(90210002)`;
    const atual = await tx.licencaCheckout.findUniqueOrThrow({ where: { id: intencao.id } });
    if (atual.status === "CONCLUIDO") return { tipo: "JA" as const };
    if (await tx.contratoAssinaturaAsaas.findUnique({ where: { asaas_subscription_id: sub.id }, select: { id: true } })) return { tipo: "JA" as const };
    if (!atual.contrato_alvo_id) return { tipo: "ERRO" as const, detalhe: "checkout de regularização sem contrato alvo" };

    const contrato = await tx.contrato.findUniqueOrThrow({ where: { id: atual.contrato_alvo_id }, include: { assinatura: true } });
    await travarAssinatura(tx, contrato.assinatura_id);
    const a = contrato.assinatura;
    const recusa = async (motivo: string) => {
      // o evento pode ser reprocessado: a recusa é registrada uma única vez por assinatura
      const jaRegistrada = await tx.licencaHistorico.count({ where: { assinatura_id: a.id, acao: "REGULARIZACAO_RECUSADA", detalhes: { path: ["asaasSubscriptionId"], equals: sub.id } } });
      if (jaRegistrada === 0) await registrarHistorico(tx, { assinaturaId: a.id, organizacaoId: a.organizacao_id, tipo: "ACAO", origem: "WEBHOOK", acao: "REGULARIZACAO_RECUSADA", motivo: `A assinatura ${sub.id.slice(0, 12)}… do Checkout de regularização NÃO foi ligada ao contrato: ${motivo}. Revisão manual; contrato, parcelas e dívida preservados.`, detalhes: { checkoutId: atual.id, asaasSubscriptionId: sub.id } });
      return { tipo: "ERRO" as const, detalhe: motivo };
    };
    if (contrato.status === "CANCELADO" || contrato.status === "ENCERRADO" || a.estado === "CANCELADA" || a.estado === "ENCERRADA" || a.cancelamento_pedido_em) return recusa("contrato cancelado, encerrado ou com cancelamento pedido");
    if (!a.asaas_customer_id || (sub.customer && sub.customer !== a.asaas_customer_id)) return recusa("o cliente da assinatura nova não é o cliente do Asaas já ligado a este contrato");

    const viva = await tx.contratoAssinaturaAsaas.findFirst({ where: { contrato_id: contrato.id, estado: "VIVA" } });
    const interrupcao = atual.interrupcao_id ? await tx.licencaInterrupcao.findUnique({ where: { id: atual.interrupcao_id } }) : null;
    if (!viva || !interrupcao || interrupcao.contrato_id !== contrato.id || interrupcao.asaas_subscription_id !== viva.asaas_subscription_id) {
      return recusa("a recorrência interrompida deste Checkout não é mais a assinatura viva do contrato (regularização já feita ou contrato alterado)");
    }

    // Parcelas devidas (nunca pagas) deixam de apontar para a cobrança remota morta; o id antigo fica no histórico.
    const naoPagas = await tx.cobranca.findMany({ where: { contrato_id: contrato.id, status: { notIn: ["CONFIRMADA", "CANCELADA"] } }, orderBy: { numero_parcela: "asc" } });
    const anteriores = naoPagas.filter((c) => c.asaas_payment_id).map((c) => ({ parcela: c.numero_parcela, asaasPaymentId: c.asaas_payment_id, status: c.status, asaasStatus: c.asaas_status }));
    if (anteriores.length > 0) await tx.cobranca.updateMany({ where: { id: { in: naoPagas.filter((c) => c.asaas_payment_id).map((c) => c.id) } }, data: { asaas_payment_id: null, fatura_url: null } });

    await tx.contratoAssinaturaAsaas.update({ where: { id: viva.id }, data: { estado: "SUBSTITUIDA", substituida_em: agora, substituida_por: sub.id, pagamentos_anteriores: anteriores } });
    await tx.contratoAssinaturaAsaas.create({ data: { contrato_id: contrato.id, asaas_subscription_id: sub.id, asaas_checkout_id: atual.asaas_checkout_id, asaas_customer_id: a.asaas_customer_id, origem: "REGULARIZACAO", vinculada_em: agora } });

    // O contrato continua UM só. Só muda a recorrência viva e o limite esperado (Plano A: o que falta pagar, nunca além das 12 do contrato).
    const restantes = atual.parcelas_restantes ?? naoPagas.length;
    await tx.contrato.update({
      where: { id: contrato.id },
      data: {
        asaas_subscription_id: sub.id,
        asaas_encerrada_por_nos_em: null,
        ...(contrato.parcelas_previstas !== null ? { limite_asaas_status: "PENDENTE", limite_asaas_esperado: restantes, limite_asaas_valor: null, limite_asaas_verificado_em: null, limite_asaas_tentativas: 0, limite_asaas_motivo: null } : {}),
      },
    });
    await tx.licencaCheckout.update({ where: { id: atual.id }, data: { status: "CONCLUIDO", asaas_subscription_id: sub.id, asaas_customer_id: a.asaas_customer_id } });
    await registrarHistorico(tx, {
      assinaturaId: a.id,
      organizacaoId: a.organizacao_id,
      tipo: "ACAO",
      origem: "WEBHOOK",
      acao: "REGULARIZACAO_ASSINATURA_VINCULADA",
      usuarioId: atual.usuario_id,
      motivo: `Checkout de regularização pago: a nova assinatura ${sub.id.slice(0, 12)}… foi ligada ao MESMO contrato (a anterior, ${viva.asaas_subscription_id.slice(0, 12)}…, ficou no histórico). Nenhum contrato ou parcela foi criado; ${restantes} parcela(s) em aberto. O acesso só volta com pagamento confirmado pelo Asaas.`,
      detalhes: { checkoutId: atual.id, asaasSubscriptionId: sub.id, assinaturaAnterior: viva.asaas_subscription_id, parcelasEmAberto: restantes, cobrancasAnteriores: anteriores },
    });
    await criarNotificacoes(tx, { assinatura: a }, [
      { tipo: "REGULARIZACAO_VINCULADA", chave: `regul-vinculo:${atual.id}`, severidade: "INFO", titulo: "Nova cobrança recorrente registrada", mensagem: "O Asaas criou a nova cobrança recorrente do seu contrato. O acesso é regularizado quando o pagamento for confirmado pelo Asaas." },
    ]);
    return { tipo: "OK" as const, assinaturaId: a.id, contratoId: contrato.id };
  });

  if (r.tipo === "JA") return { resultado: "JA_VINCULADA", detalhe: "regularização já concluída" };
  if (r.tipo === "ERRO") return { resultado: "ERRO", detalhe: r.detalhe };

  // Traz as cobranças geradas pelo Asaas e confere o limite da recorrência nova. Falha aqui nunca derruba o evento (a rotina repete).
  const api = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  if (api) await conciliarAssinatura(r.assinaturaId, api, agora).catch(() => undefined);
  await garantirLimiteDoContrato(r.contratoId, { api: api ?? undefined, agora }).catch(() => undefined);
  await persistirAvaliacao(r.assinaturaId, "WEBHOOK", agora);
  return { resultado: "VINCULADA", detalhe: "assinatura nova ligada ao contrato existente", assinaturaId: r.assinaturaId };
}
