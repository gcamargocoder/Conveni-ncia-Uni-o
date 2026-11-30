import type { Prisma } from "@prisma/client";
import { centavosDoValor, type AcaoCobranca } from "@/lib/licenca/asaas-eventos";
import { somarMeses } from "@/lib/licenca/cronograma";
import { iso, paraDate, travarAssinatura, criarNotificacoes, registrarHistorico } from "./nucleo";
import { prisma } from "../prisma/client";
import { regularizarInterrupcao } from "./regularizacao.service";

/**
 * Aplica o retrato de UM pagamento do Asaas (vindo de webhook ou de conciliação) na cobrança interna, de forma
 * idempotente e segura contra eventos duplicados, atrasados e fora de ordem. Só o status do PRÓPRIO pagamento
 * (CONFIRMED/RECEIVED/RECEIVED_IN_CASH) com o valor esperado vira CONFIRMADA — o retorno do navegador nunca confirma nada.
 */

export interface PagamentoRecebido {
  id: string;
  subscription: string | null;
  status: string;
  value: number | null;
  dueDate: string | null;
  invoiceUrl: string | null;
  paymentDate: string | null;
}

export interface ResultadoAplicacao {
  resultado: "APLICADO" | "IGNORADO" | "ERRO";
  detalhe: string;
  assinaturaId?: string;
  cobrancaId?: string;
}

const DATA = /^\d{4}-\d{2}-\d{2}$/;

export function lerPagamento(bruto: unknown): PagamentoRecebido | null {
  if (typeof bruto !== "object" || bruto === null) return null;
  const p = bruto as Record<string, unknown>;
  if (typeof p.id !== "string" || p.id.length === 0) return null;
  return {
    id: p.id,
    subscription: typeof p.subscription === "string" ? p.subscription : null,
    status: typeof p.status === "string" ? p.status : "",
    value: typeof p.value === "number" ? p.value : null,
    dueDate: typeof p.dueDate === "string" && DATA.test(p.dueDate) ? p.dueDate : null,
    invoiceUrl: typeof p.invoiceUrl === "string" ? p.invoiceUrl.slice(0, 500) : null,
    paymentDate: typeof p.paymentDate === "string" && DATA.test(p.paymentDate) ? p.paymentDate : null,
  };
}

export async function aplicarPagamento(pag: PagamentoRecebido, acao: AcaoCobranca, instante: Date): Promise<ResultadoAplicacao> {
  if (acao.tipo === "IGNORAR") return { resultado: "IGNORADO", detalhe: acao.motivo };

  // 1) A que contrato pertence? Pela assinatura do Asaas (sub_...) ou por um pagamento já vinculado.
  const porPagamento = await prisma.cobranca.findUnique({ where: { asaas_payment_id: pag.id }, select: { contrato_id: true, assinatura_id: true } });
  const contrato = porPagamento
    ? await prisma.contrato.findUnique({ where: { id: porPagamento.contrato_id } })
    : pag.subscription
      ? await prisma.contrato.findUnique({ where: { asaas_subscription_id: pag.subscription } })
      : null;
  if (!contrato) return { resultado: "IGNORADO", detalhe: "pagamento de uma assinatura que não é nossa" };
  // Cobrança de uma assinatura criada por REGULARIZAÇÃO: casa com as parcelas devidas EM ORDEM (nunca por data) e não mexe no vencimento
  // original da parcela (a dívida e a data de vencimento do contrato não mudam por causa da nova recorrência).
  const regularizacao = pag.subscription
    ? (await prisma.contratoAssinaturaAsaas.findFirst({ where: { asaas_subscription_id: pag.subscription, contrato_id: contrato.id, origem: "REGULARIZACAO", estado: "VIVA" }, select: { id: true } })) !== null
    : false;

  return prisma.$transaction(async (tx): Promise<ResultadoAplicacao> => {
    await travarAssinatura(tx, contrato.assinatura_id);
    const assinaturaId = contrato.assinatura_id;
    const cobrancas = await tx.cobranca.findMany({ where: { contrato_id: contrato.id }, orderBy: { numero_parcela: "asc" } });

    // 2) Qual parcela? (a) vínculo já feito; (b) mesmo vencimento ainda sem vínculo; (c) a primeira sem vínculo; (d) nova parcela.
    let cob = regularizacao
      ? (cobrancas.find((c) => c.asaas_payment_id === pag.id) ?? cobrancas.find((c) => !c.asaas_payment_id && c.status !== "CONFIRMADA" && c.status !== "CANCELADA"))
      : (cobrancas.find((c) => c.asaas_payment_id === pag.id) ??
        (pag.dueDate ? cobrancas.find((c) => !c.asaas_payment_id && iso(c.vencimento) === pag.dueDate) : undefined) ??
        cobrancas.find((c) => !c.asaas_payment_id && c.status === "PENDENTE"));

    const valorCentavos = centavosDoValor(pag.value);
    if (!cob) {
      const proxima = (cobrancas.reduce((m, c) => Math.max(m, c.numero_parcela), 0) || 0) + 1;
      if (contrato.parcelas_previstas !== null && proxima > contrato.parcelas_previstas) {
        return { resultado: "ERRO", detalhe: `o contrato prevê ${contrato.parcelas_previstas} cobranças; o Asaas enviou uma além do limite (conciliação cancelará o excedente)`, assinaturaId };
      }
      if (!pag.dueDate) return { resultado: "ERRO", detalhe: "pagamento novo sem data de vencimento", assinaturaId };
      cob = await tx.cobranca.create({
        data: {
          contrato_id: contrato.id,
          assinatura_id: assinaturaId,
          numero_parcela: proxima,
          vencimento: paraDate(pag.dueDate),
          valor_centavos: valorCentavos ?? contrato.valor_mensal_centavos,
          asaas_payment_id: pag.id,
        },
      });
    }

    // 3) Ordem: um evento mais antigo que o último já aplicado não pode desfazer o que é mais novo.
    const atrasado = cob.ultimo_evento_em !== null && instante.getTime() < cob.ultimo_evento_em.getTime();
    if (atrasado && acao.tipo === "STATUS") {
      return { resultado: "IGNORADO", detalhe: "evento atrasado (anterior ao último já aplicado)", assinaturaId, cobrancaId: cob.id };
    }

    const dados: Prisma.CobrancaUpdateInput = {};
    if (!cob.asaas_payment_id) dados.asaas_payment_id = pag.id;
    if (!atrasado) {
      dados.asaas_status = pag.status.slice(0, 60) || null;
      dados.ultimo_evento_em = instante;
    }
    if (pag.invoiceUrl) dados.fatura_url = pag.invoiceUrl;
    // Pagamento ainda não vinculado: o vencimento do Asaas é a verdade.
    if (!regularizacao && !cob.asaas_payment_id && pag.dueDate && iso(cob.vencimento) !== pag.dueDate) dados.vencimento = paraDate(pag.dueDate);

    const ajusteVencimento = dados.vencimento ? { de: iso(cob.vencimento), para: pag.dueDate } : null;
    let confirmouAgora = false;
    let statusMantido = false;
    if (acao.tipo === "STATUS") {
      if (acao.status === "CONFIRMADA") {
        if (valorCentavos !== cob.valor_centavos) {
          // Confirmação com valor diferente do contratado: não regulariza sozinha; fica para revisão humana.
          await tx.cobranca.update({ where: { id: cob.id }, data: dados });
          return { resultado: "ERRO", detalhe: `valor pago (${valorCentavos ?? "?"} centavos) diferente do esperado (${cob.valor_centavos})`, assinaturaId, cobrancaId: cob.id };
        }
        confirmouAgora = cob.status !== "CONFIRMADA";
        dados.status = "CONFIRMADA";
        dados.paga_em = cob.paga_em ?? (pag.paymentDate ? paraDate(pag.paymentDate) : instante);
      } else if (acao.status === "CANCELADA" && cob.status !== "CONFIRMADA" && (await tx.licencaInterrupcao.count({ where: { contrato_id: contrato.id, estado: "ABERTA" } })) > 0) {
        // A cobrança foi REMOVIDA no Asaas junto com a recorrência interrompida: a parcela continua devida (não vira "cancelada").
        statusMantido = true;
      } else {
        dados.status = acao.status;
        if (cob.status === "CONFIRMADA") dados.paga_em = null;
      }
    }
    await tx.cobranca.update({ where: { id: cob.id }, data: dados });

    // O vencimento do Asaas prevalece (é o que o cliente efetivamente paga), mas qualquer diferença em relação ao calendário
    // ancorado na data da contratação fica REGISTRADA (a doc do Asaas não descreve o cálculo para os dias 29–31).
    if (ajusteVencimento) {
      const a = await tx.assinatura.findUniqueOrThrow({ where: { id: assinaturaId }, select: { organizacao_id: true } });
      await registrarHistorico(tx, {
        assinaturaId,
        organizacaoId: a.organizacao_id,
        tipo: "ACAO",
        origem: "SISTEMA",
        acao: "VENCIMENTO_AJUSTADO_PELO_ASAAS",
        motivo: `Parcela ${cob.numero_parcela}: calendário interno ${ajusteVencimento.de}, vencimento informado pelo Asaas ${ajusteVencimento.para}`,
        detalhes: ajusteVencimento,
      });
    }

    if (confirmouAgora) {
      // Pagamento confirmado durante a regularização da recorrência interrompida: regulariza (e o acesso volta pela avaliação).
      await regularizarInterrupcao(tx, { contratoId: contrato.id, motivo: `pagamento da parcela ${cob.numero_parcela} confirmado pelo Asaas`, agora: instante });
      const assinatura = await tx.assinatura.findUniqueOrThrow({ where: { id: assinaturaId } });
      await criarNotificacoes(tx, { assinatura }, [
        {
          tipo: "PAGAMENTO_CONFIRMADO",
          chave: `pago:${cob.id}`,
          severidade: "INFO",
          titulo: "Pagamento confirmado",
          mensagem: `Recebemos o pagamento da parcela ${cob.numero_parcela}. Obrigado!`,
        },
      ]);
      // Plano mensal: sempre existe a próxima parcela projetada (o Asaas ajusta o vencimento quando enviar PAYMENT_CREATED).
      if (contrato.tipo === "MENSAL") {
        const maior = Math.max(cob.numero_parcela, ...cobrancas.map((c) => c.numero_parcela));
        await tx.cobranca.createMany({
          data: [{ contrato_id: contrato.id, assinatura_id: assinaturaId, numero_parcela: maior + 1, vencimento: paraDate(somarMeses(iso(contrato.inicio), maior)), valor_centavos: contrato.valor_mensal_centavos }],
          skipDuplicates: true,
        });
      }
    }
    return { resultado: "APLICADO", detalhe: statusMantido ? `cobrança ${cob.numero_parcela} removida no Asaas com a recorrência: continua devida` : acao.tipo === "STATUS" ? `cobrança ${cob.numero_parcela} → ${dados.status}` : "dados da cobrança atualizados", assinaturaId, cobrancaId: cob.id };
  });
}
