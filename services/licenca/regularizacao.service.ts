import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { prazoDaRegularizacao } from "@/lib/licenca/regularizacao";
import { dataBR } from "@/lib/licenca/politica";
import { criarNotificacoes, iso, paraDate, persistirAvaliacao, registrarHistorico, travarAssinatura } from "./nucleo";

/**
 * REGULARIZAÇÃO DA RECORRÊNCIA INTERROMPIDA (prazo de 7 dias corridos). Quando o Asaas informa que a assinatura foi removida/inativada
 * (SUBSCRIPTION_DELETED / SUBSCRIPTION_INACTIVATED, ou a conciliação encontra `deleted`/INACTIVE) e NÓS não a encerramos:
 *  - registra a interrupção (uma só por contrato + assinatura do Asaas: idempotente) com o dia civil e o último dia liberado;
 *  - NÃO suspende na hora, NÃO quita, NÃO cancela contrato/parcelas/dívida e NÃO apaga nada;
 *  - as cobranças removidas pelo Asaas junto com a assinatura continuam devidas (parcela restabelecida);
 *  - pagamento confirmado de uma parcela do contrato regulariza; sem isso, depois do prazo a política suspende o acesso.
 * Os avisos diários e a suspensão nascem da avaliação (`persistirAvaliacao`), com chave por dia: nada duplica.
 */

export type ResultadoInterrupcao =
  | { resultado: "ABERTA"; detalhe: string; interrupcaoId: string; assinaturaId: string }
  | { resultado: "JA_EXISTIA"; detalhe: string; interrupcaoId: string; assinaturaId: string }
  | { resultado: "NAO_SE_APLICA"; detalhe: string; assinaturaId?: string }
  | { resultado: "NAO_NOSSA"; detalhe: string };

/** Janela para reconhecer uma cobrança cancelada como consequência da remoção da assinatura (e não de uma decisão separada). */
const JANELA_COBRANCA_REMOVIDA_MS = 10 * 60 * 1000;

export async function registrarInterrupcao(p: { subscriptionId: string; origem: "WEBHOOK" | "CONCILIACAO"; evento: string; instante: Date; agora?: Date }): Promise<ResultadoInterrupcao> {
  const agora = p.agora ?? new Date();
  const hojeAgora = hojeLocal(agora);
  const contrato = await prisma.contrato.findUnique({ where: { asaas_subscription_id: p.subscriptionId }, include: { assinatura: true, cobrancas: true } });
  if (!contrato) return { resultado: "NAO_NOSSA", detalhe: "assinatura que não é nossa" };
  const a = contrato.assinatura;

  // Quando NÃO é uma interrupção a regularizar: o encerramento foi nosso, o contrato acabou ou não há nada devido.
  let naoSeAplica: string | null = null;
  if (contrato.asaas_encerrada_por_nos_em) naoSeAplica = "encerrada pelo próprio sistema (cancelamento/limite do contrato)";
  else if (contrato.status === "CANCELADO" || contrato.status === "ENCERRADO") naoSeAplica = `contrato ${contrato.status.toLowerCase()}`;
  else if (a.estado === "CANCELADA" || a.estado === "ENCERRADA") naoSeAplica = `assinatura ${a.estado.toLowerCase()}`;
  else if (a.cancelamento_pedido_em || a.cancelamento_efetivo_em) naoSeAplica = "cancelamento solicitado/agendado";
  else if (contrato.tipo === "ANUAL" && contrato.fim && iso(contrato.fim) <= hojeAgora) naoSeAplica = "o contrato de prazo fechado já terminou";
  else if (contrato.parcelas_previstas !== null && contrato.cobrancas.filter((c) => c.status === "CONFIRMADA").length >= contrato.parcelas_previstas) naoSeAplica = "todas as parcelas do contrato já foram pagas";
  if (naoSeAplica) return { resultado: "NAO_SE_APLICA", detalhe: naoSeAplica, assinaturaId: a.id };

  const inicio = p.origem === "CONCILIACAO" ? hojeAgora : hojeLocal(p.instante);
  const prazo = prazoDaRegularizacao(inicio);

  const r = await prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, a.id);
    const existente = await tx.licencaInterrupcao.findUnique({ where: { contrato_id_asaas_subscription_id: { contrato_id: contrato.id, asaas_subscription_id: p.subscriptionId } } });
    if (existente) return { jaExistia: true as const, id: existente.id };

    const criada = await tx.licencaInterrupcao.create({
      data: { organizacao_id: a.organizacao_id, assinatura_id: a.id, contrato_id: contrato.id, asaas_subscription_id: p.subscriptionId, origem: p.origem, evento: p.evento.slice(0, 80), inicio: paraDate(inicio), ultimo_dia: paraDate(prazo.ultimoDia), detectada_em: agora },
    });

    // Cobranças removidas pelo Asaas junto com a assinatura continuam DEVIDAS: o cancelamento da cobrança remota não cancela a dívida.
    const janelaIni = new Date(p.instante.getTime() - JANELA_COBRANCA_REMOVIDA_MS);
    const janelaFim = new Date(p.instante.getTime() + JANELA_COBRANCA_REMOVIDA_MS);
    const restabelecidas = await restabelecerCobrancasRemovidas(tx, contrato.id, janelaIni, janelaFim);

    await registrarHistorico(tx, {
      assinaturaId: a.id,
      organizacaoId: a.organizacao_id,
      tipo: "ACAO",
      origem: p.origem === "WEBHOOK" ? "WEBHOOK" : "CONCILIACAO",
      acao: "RECORRENCIA_INTERROMPIDA",
      motivo: `${p.evento}: a recorrência da assinatura ${p.subscriptionId.slice(0, 12)}… foi interrompida no Asaas sem cancelamento nosso. Prazo de regularização de 7 dias corridos: ${dataBR(inicio)} a ${dataBR(prazo.ultimoDia)} (suspensão em ${dataBR(prazo.suspensaoEm)}). Contrato, parcelas, valores e dívida preservados; nada foi quitado nem cancelado.`,
      detalhes: { interrupcaoId: criada.id, inicio, ultimoDia: prazo.ultimoDia, suspensaoEm: prazo.suspensaoEm, origem: p.origem, parcelasRestabelecidas: restabelecidas },
    });
    return { jaExistia: false as const, id: criada.id };
  });

  // Estado, aviso do dia e (se o prazo já venceu) a suspensão nascem da avaliação — idempotente por chave.
  await persistirAvaliacao(a.id, p.origem === "WEBHOOK" ? "WEBHOOK" : "CONCILIACAO", agora);
  return r.jaExistia
    ? { resultado: "JA_EXISTIA", detalhe: "interrupção já registrada", interrupcaoId: r.id, assinaturaId: a.id }
    : { resultado: "ABERTA", detalhe: `prazo de regularização até ${dataBR(prazo.ultimoDia)}`, interrupcaoId: r.id, assinaturaId: a.id };
}

/** Parcelas nunca pagas, canceladas há instantes por causa da remoção remota: voltam a PENDENTE (continuam devidas). */
async function restabelecerCobrancasRemovidas(tx: Prisma.TransactionClient, contratoId: string, de: Date, ate: Date): Promise<number> {
  const r = await tx.cobranca.updateMany({
    where: { contrato_id: contratoId, status: "CANCELADA", paga_em: null, asaas_payment_id: { not: null }, ultimo_evento_em: { gte: de, lte: ate } },
    data: { status: "PENDENTE" },
  });
  return r.count;
}

/** A recorrência continua interrompida e ainda dentro do prazo (ou vencido sem regularizar) para este contrato? */
export async function interrupcaoAberta(c: Prisma.TransactionClient | typeof prisma, contratoId: string) {
  return c.licencaInterrupcao.findFirst({ where: { contrato_id: contratoId, estado: "ABERTA" } });
}

/**
 * Regulariza a interrupção ABERTA do contrato (pagamento confirmado ou assinatura reativada no Asaas). Dentro da transação de quem
 * confirmou o pagamento: tudo ou nada. Idempotente: sem interrupção aberta, não faz nada.
 */
export async function regularizarInterrupcao(tx: Prisma.TransactionClient, p: { contratoId: string; motivo: string; agora?: Date }): Promise<boolean> {
  const agora = p.agora ?? new Date();
  const aberta = await tx.licencaInterrupcao.findFirst({ where: { contrato_id: p.contratoId, estado: "ABERTA" } });
  if (!aberta) return false;
  const r = await tx.licencaInterrupcao.updateMany({ where: { id: aberta.id, estado: "ABERTA" }, data: { estado: "REGULARIZADA", encerrada_em: agora, encerrada_motivo: p.motivo.slice(0, 300) } });
  if (r.count !== 1) return false;
  const assinatura = await tx.assinatura.findUniqueOrThrow({ where: { id: aberta.assinatura_id } });
  await registrarHistorico(tx, { assinaturaId: aberta.assinatura_id, organizacaoId: aberta.organizacao_id, tipo: "ACAO", origem: "SISTEMA", acao: "RECORRENCIA_REGULARIZADA", motivo: `Interrupção da recorrência (${dataBR(iso(aberta.inicio))}) regularizada: ${p.motivo}`, detalhes: { interrupcaoId: aberta.id } });
  await criarNotificacoes(tx, { assinatura }, [
    { tipo: "RECORRENCIA_REGULARIZADA", chave: `regul-ok:${aberta.id}`, severidade: "INFO", titulo: "Cobrança regularizada", mensagem: `A situação da cobrança recorrente foi regularizada (${p.motivo}). O acesso segue conforme as regras da assinatura.` },
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// Rotina diária (independe de o cliente abrir a aplicação)
// ---------------------------------------------------------------------------

export interface ResultadoRotinaRegularizacao {
  assinaturasAvaliadas: number;
  avisosNovos: number;
  suspensoes: number;
}

/**
 * Avalia TODAS as assinaturas com interrupção aberta: cria o aviso do dia (uma vez) e aplica a suspensão quando o prazo vence,
 * com histórico e notificações. Pode rodar quantas vezes quiser no dia: as chaves por dia/estado impedem duplicidade.
 */
export async function avaliarInterrupcoesAbertas(agora: Date = new Date()): Promise<ResultadoRotinaRegularizacao> {
  const abertas = await prisma.licencaInterrupcao.findMany({ where: { estado: "ABERTA" }, select: { assinatura_id: true }, distinct: ["assinatura_id"] });
  let avisosNovos = 0;
  let suspensoes = 0;
  for (const { assinatura_id } of abertas) {
    const antes = await prisma.assinatura.findUnique({ where: { id: assinatura_id }, select: { estado: true, organizacao_id: true } });
    const notifAntes = await prisma.licencaNotificacao.count({ where: { assinatura_id } });
    await persistirAvaliacao(assinatura_id, "SISTEMA", agora);
    const depois = await prisma.assinatura.findUnique({ where: { id: assinatura_id }, select: { estado: true } });
    avisosNovos += (await prisma.licencaNotificacao.count({ where: { assinatura_id } })) - notifAntes;
    if (antes && depois && antes.estado !== "SUSPENSA" && depois.estado === "SUSPENSA") suspensoes++;
  }
  return { assinaturasAvaliadas: abertas.length, avisosNovos, suspensoes };
}
