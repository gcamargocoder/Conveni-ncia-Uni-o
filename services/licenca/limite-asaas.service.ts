import type { Contrato } from "@prisma/client";
import { prisma } from "../prisma/client";
import { configAsaas } from "@/lib/licenca/config";
import { dataBR } from "@/lib/licenca/politica";
import { somarMeses } from "@/lib/licenca/cronograma";
import { AsaasErro, criarAsaasApi, type AsaasApi, type AssinaturaAsaasDetalhe } from "./asaas.client";
import { criarNotificacoes, iso, registrarHistorico } from "./nucleo";

/**
 * LIMITE DE COBRANÇAS DO PLANO A NO ASAAS (12). O Checkout hospedado NÃO aceita `maxPayments` (só `endDate`), então a assinatura
 * nasce SEM esse campo (comprovado no Sandbox). Esta proteção, aplicada quando o Asaas cria a assinatura:
 *   1. consulta a assinatura direto no Asaas;
 *   2. confere `maxPayments` === 12 (o esperado vem do contrato: `parcelas_previstas`);
 *   3. se diferente, corrige por `PUT /subscriptions/{id}` com `maxPayments: 12`;
 *   4. CONSULTA DE NOVO e só então considera o limite confirmado (a resposta do PUT não basta);
 *   5. registra divergência, tentativa de correção, resultado e falha no histórico e avisa a plataforma quando não confirma.
 * Se não for possível confirmar (Asaas fora do ar, timeout, PUT recusado, valor diferente depois do PUT), o contrato fica
 * `NAO_CONFIRMADO` — NUNCA "confirmado por presunção" — e a verificação é repetida pela rotina diária.
 *
 * É IDEMPOTENTE (evento duplicado ou simultâneo repete consultas, nunca duplica histórico/aviso: a transição de estado é
 * condicional no banco) e NÃO substitui as outras proteções: trigger do banco que impede a 13ª parcela e a conciliação que
 * cancela excedente. Ela também não PROVA que o Asaas não cobrará a 13ª: isso exige teste controlado (ver SANDBOX_ASAAS.md).
 */

/**
 * ENDDATE_CONFIRMADO = o PUT de maxPayments foi aceito, mas a consulta NÃO devolve o campo (comprovado no Sandbox: a assinatura criada
 * pelo Checkout não expõe `maxPayments` no GET) e o `endDate` consultado é exatamente o 12º vencimento do contrato. É um estado FINAL
 * honesto: o término está confirmado pela data; o `maxPayments` NÃO está confirmado; a 13ª cobrança NÃO está provada como impossível.
 */
export type StatusLimite = "NAO_APLICAVEL" | "PENDENTE" | "CONFIRMADO" | "CORRIGIDO" | "ENDDATE_CONFIRMADO" | "NAO_CONFIRMADO";

export interface ResultadoLimite {
  status: StatusLimite;
  esperado: number;
  /** maxPayments devolvido pelo Asaas na última consulta (null = o Asaas não devolveu o campo). */
  valor: number | null;
  motivo?: string;
  /** Verificação nova (false = já estava confirmado, nenhuma chamada foi feita). */
  verificado: boolean;
}

/** Intervalo mínimo entre novas tentativas quando não foi possível confirmar (a rotina diária respeita). */
export const INTERVALO_REVERIFICACAO_LIMITE_MS = 60 * 60 * 1000;

const FINAIS = new Set<StatusLimite>(["CONFIRMADO", "CORRIGIDO", "ENDDATE_CONFIRMADO"]);

export const aplicavel = (c: Pick<Contrato, "parcelas_previstas" | "asaas_subscription_id" | "status">): boolean =>
  c.parcelas_previstas !== null && !!c.asaas_subscription_id && c.status !== "CANCELADO" && c.status !== "ENCERRADO";

const resumoErro = (e: unknown): string => (e instanceof AsaasErro ? e.message : "falha inesperada ao falar com o Asaas").slice(0, 300);

/**
 * Uma verificação por contrato de cada vez (trava consultiva do PostgreSQL mantida durante as chamadas ao Asaas): verificações
 * simultâneas se enfileiram, a primeira corrige e registra, e as seguintes encontram o estado final sem repetir PUT nem histórico.
 */
export async function garantirLimiteDoContrato(contratoId: string, opcoes: { api?: AsaasApi; agora?: Date } = {}): Promise<ResultadoLimite | null> {
  return prisma.$transaction(
    async (trava) => {
      await trava.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`limite:${contratoId}`}, 0))`;
      return verificarLimiteDoContrato(contratoId, opcoes);
    },
    { timeout: 60_000, maxWait: 60_000 }
  );
}

async function verificarLimiteDoContrato(contratoId: string, opcoes: { api?: AsaasApi; agora?: Date }): Promise<ResultadoLimite | null> {
  const agora = opcoes.agora ?? new Date();
  const contrato = await prisma.contrato.findUnique({ where: { id: contratoId }, include: { assinatura: { include: { organizacao: { select: { nome: true } } } } } });
  if (!contrato || !aplicavel(contrato)) return null;
  const esperado = contrato.limite_asaas_esperado ?? contrato.parcelas_previstas!;
  const atual = contrato.limite_asaas_status as StatusLimite;
  // Já confirmado: eventos repetidos não repetem chamadas ao Asaas.
  if (FINAIS.has(atual)) return { status: atual, esperado, valor: contrato.limite_asaas_valor, verificado: false };

  const api = opcoes.api ?? (configAsaas().configurado ? criarAsaasApi() : null);
  const subId = contrato.asaas_subscription_id!;
  let status: StatusLimite = "NAO_CONFIRMADO";
  let valor: number | null = null;
  let motivo: string | undefined;
  let encontrado: number | null = null;
  let tentouCorrigir = false;
  let respostaDoPut: number | null = null;
  let endDate: string | null = null;
  // Recorrência de REGULARIZAÇÃO: termina na última parcela que faltava (e não no 12º vencimento original do contrato).
  const regul = await prisma.licencaCheckout.findFirst({ where: { asaas_subscription_id: subId, finalidade: "REGULARIZACAO" }, select: { proximo_vencimento: true, parcelas_restantes: true } });
  const fimEsperado = regul?.proximo_vencimento && regul.parcelas_restantes ? somarMeses(iso(regul.proximo_vencimento), regul.parcelas_restantes - 1) : contrato.parcelas_previstas !== null ? somarMeses(iso(contrato.inicio), contrato.parcelas_previstas - 1) : null; // 12º vencimento (`fim` do contrato é o fim do prazo, não a última parcela)

  if (!api) {
    motivo = "integração com o Asaas não configurada: o limite não pôde ser conferido";
  } else {
    try {
      const det = await api.obterAssinatura(subId);
      encontrado = det.maxPayments ?? null;
      valor = encontrado;
      endDate = det.endDate ?? null;
      if (det.deleted === true) {
        motivo = "assinatura removida no Asaas: não há limite a conferir";
      } else if (encontrado === esperado) {
        status = "CONFIRMADO";
      } else {
        tentouCorrigir = true;
        const put: AssinaturaAsaasDetalhe = await api.atualizarAssinatura(subId, { maxPayments: esperado });
        respostaDoPut = put.maxPayments ?? null;
        // A resposta do PUT não é prova: consulta de novo o que o Asaas realmente gravou.
        const depois = await api.obterAssinatura(subId);
        valor = depois.maxPayments ?? null;
        endDate = depois.endDate ?? endDate;
        if (valor === esperado) status = "CORRIGIDO";
        else if (valor === null && endDate !== null && fimEsperado !== null && endDate === fimEsperado) {
          // O Asaas aceitou o PUT mas o GET não devolve maxPayments: confirma só o que PODE ser lido (o endDate) e diz claramente o que não foi confirmado.
          status = "ENDDATE_CONFIRMADO";
          motivo = `maxPayments não é legível na consulta (PUT aceito, resposta do PUT: ${respostaDoPut ?? "sem o campo"}); endDate ${endDate} confere com o 12º vencimento`;
        } else motivo = `o Asaas aceitou a correção, mas a nova consulta devolveu maxPayments=${valor ?? "ausente"} (esperado ${esperado})`;
      }
    } catch (e) {
      motivo = `falha ao verificar/corrigir o limite no Asaas: ${resumoErro(e)}`;
    }
  }

  const org = contrato.assinatura.organizacao.nome;
  const detalhes = { esperado, encontrado, tentouCorrigir, respostaDoPut, valorAposConsulta: valor, endDateNoAsaas: endDate, endDateEsperado: fimEsperado, status };

  await prisma.$transaction(async (tx) => {
    // tentativas e última verificação sempre andam; o histórico/aviso só nasce na MUDANÇA de estado (condicional → idempotente sob concorrência)
    await tx.contrato.update({ where: { id: contratoId }, data: { limite_asaas_valor: valor, limite_asaas_verificado_em: agora, limite_asaas_tentativas: { increment: 1 }, limite_asaas_motivo: motivo ?? null } });
    // um estado FINAL nunca é sobrescrito por uma verificação concorrente (ex.: "CONFIRMADO" lido depois de outra ter "CORRIGIDO")
    const mudou = await tx.contrato.updateMany({ where: { id: contratoId, limite_asaas_status: { notIn: [status, ...FINAIS] } }, data: { limite_asaas_status: status } });
    if (mudou.count !== 1) return;
    const base = { assinaturaId: contrato.assinatura_id, organizacaoId: contrato.assinatura.organizacao_id, tipo: "ACAO" as const, origem: "SISTEMA" as const, detalhes };
    if (tentouCorrigir) {
      await registrarHistorico(tx, { ...base, acao: "LIMITE_ASAAS_DIVERGENTE", motivo: `O Asaas devolveu maxPayments=${encontrado ?? "ausente"} para um contrato de ${esperado} cobranças. Correção por PUT tentada.` });
    }
    if (status === "CONFIRMADO") {
      await registrarHistorico(tx, { ...base, acao: "LIMITE_ASAAS_CONFIRMADO", motivo: `Limite de ${esperado} cobranças confirmado no Asaas (maxPayments=${valor}). Isto NÃO prova que o Asaas não gerará uma cobrança extra.` });
    } else if (status === "ENDDATE_CONFIRMADO") {
      await registrarHistorico(tx, { ...base, acao: "LIMITE_ASAAS_ENDDATE_CONFIRMADO", motivo: `Término do contrato confirmado pelo endDate no Asaas (${endDate}, 12º vencimento). O maxPayments NÃO pôde ser confirmado pela consulta (o Asaas não devolve o campo para assinaturas do Checkout) e isto NÃO prova que o Asaas não gerará uma cobrança extra.` });
      await criarNotificacoes(tx, { assinatura: contrato.assinatura }, [
        {
          tipo: "LIMITE_ASAAS_PLATAFORMA",
          chave: `plat:limite-enddate:${contratoId}`,
          severidade: "INFO",
          destino: "PLATAFORMA",
          titulo: `Limite por endDate: ${org}`,
          mensagem: `${org}: o término do Plano A está confirmado pelo endDate (${endDate}), mas o maxPayments=12 não pôde ser confirmado pela consulta ao Asaas. A 13ª cobrança continua protegida pelo trigger do banco e pela conciliação; não está provada no Asaas.`,
        },
      ]);
    } else if (status === "CORRIGIDO") {
      await registrarHistorico(tx, { ...base, acao: "LIMITE_ASAAS_CORRIGIDO", motivo: `Limite corrigido por PUT e confirmado em nova consulta (maxPayments=${valor}, esperado ${esperado}). Isto NÃO prova que o Asaas não gerará uma cobrança extra.` });
    } else {
      await registrarHistorico(tx, { ...base, acao: "LIMITE_ASAAS_NAO_CONFIRMADO", motivo: `Limite de ${esperado} cobranças NÃO confirmado: ${motivo}. O Plano A não deve ser considerado validado; nova tentativa pela rotina diária.` });
      await criarNotificacoes(tx, { assinatura: contrato.assinatura }, [
        {
          tipo: "LIMITE_ASAAS_PLATAFORMA",
          chave: `plat:limite:${contratoId}`,
          severidade: "CRITICA",
          destino: "PLATAFORMA",
          titulo: `Limite de ${esperado} cobranças não confirmado: ${org}`,
          mensagem: `${org}: não foi possível confirmar no Asaas o limite de ${esperado} cobranças do Plano A (${motivo}). Verificado em ${dataBR(iso(agora))}. O contrato segue vigente; o sistema repete a verificação e as proteções internas (trigger e conciliação) continuam ativas, mas a inconsistência precisa de atenção.`,
        },
      ]);
    }
  });
  return { status, esperado, valor, motivo, verificado: true };
}

/**
 * Rotina: repete a verificação dos contratos ainda não confirmados (PENDENTE/NAO_CONFIRMADO), respeitando um intervalo mínimo
 * entre tentativas. Devolve quantos foram verificados.
 */
export async function reverificarLimitesPendentes(opcoes: { api?: AsaasApi; agora?: Date; limite?: number } = {}): Promise<{ verificados: number; confirmados: number; naoConfirmados: number }> {
  const agora = opcoes.agora ?? new Date();
  const desde = new Date(agora.getTime() - INTERVALO_REVERIFICACAO_LIMITE_MS);
  const candidatos = await prisma.contrato.findMany({
    where: {
      parcelas_previstas: { not: null },
      asaas_subscription_id: { not: null },
      status: { notIn: ["CANCELADO", "ENCERRADO"] },
      limite_asaas_status: { in: ["PENDENTE", "NAO_CONFIRMADO"] },
      OR: [{ limite_asaas_verificado_em: null }, { limite_asaas_verificado_em: { lt: desde } }],
    },
    orderBy: { created_at: "asc" },
    take: opcoes.limite ?? 50,
    select: { id: true },
  });
  let confirmados = 0;
  let naoConfirmados = 0;
  for (const c of candidatos) {
    const r = await garantirLimiteDoContrato(c.id, { api: opcoes.api, agora });
    if (r && (r.status === "CONFIRMADO" || r.status === "CORRIGIDO")) confirmados++;
    else if (r) naoConfirmados++;
  }
  return { verificados: candidatos.length, confirmados, naoConfirmados };
}
