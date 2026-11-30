import { Prisma } from "@prisma/client";
import { prisma } from "../prisma/client";
import { hojeLocal } from "@/lib/utils/fuso";
import { ehDataIso } from "@/lib/licenca/cronograma";
import { MARCO_ARREPENDIMENTO, marcoDoArrependimento, type DatasDoArrependimento } from "@/lib/contrato/regras";
import { registrarAuditoria } from "../plataforma/auditoria.service";
import { LicencaErro } from "./erro";
import { iso, paraDate, travarAssinatura } from "./nucleo";
import { calcularDescontinuacaoDaAssinatura } from "./calculos-contrato.service";

/**
 * CONTROLE ADMINISTRATIVO de multas e restituições. Só REGISTRA e ACOMPANHA o que a SYSGC decide e executa MANUALMENTE, fora do
 * sistema: nada aqui cobra, estorna, chama o Asaas ou envia mensagem. Calculado ≠ decidido ≠ executado — cada etapa tem estado,
 * responsável e data próprios. Toda mudança acontece numa transação, com a linha travada (sem duplicidade em requisições
 * simultâneas), gera uma linha em `financeiro_historico` (valores anteriores/novos) e um evento em `auditoria_plataforma`.
 * Estados finais e o histórico são imutáveis também no banco (gatilhos). Autorização é de quem chama (ações da plataforma).
 */

type Tx = Prisma.TransactionClient;
export interface Ator {
  tipo: "ADMIN" | "CLIENTE" | "SISTEMA";
  id: string | null;
}

const MAX_TEXTO = 500;
const MAX_REF = 120;

function texto(v: unknown, nome: string, min: number, max = MAX_TEXTO, obrigatorio = true): string | null {
  const t = typeof v === "string" ? v.replace(/\u0000/g, "").trim() : "";
  if (!t) {
    if (obrigatorio && min > 0) throw new LicencaErro(`Informe ${nome}.`, "CAMPO_OBRIGATORIO");
    return null;
  }
  if (t.length < min) throw new LicencaErro(`${nome[0].toUpperCase()}${nome.slice(1)}: mínimo de ${min} caracteres.`, "CAMPO_CURTO");
  if (t.length > max) throw new LicencaErro(`${nome[0].toUpperCase()}${nome.slice(1)}: máximo de ${max} caracteres.`, "CAMPO_LONGO");
  return t;
}
function centavos(v: unknown, nome: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0 || v > 100_000_000) throw new LicencaErro(`${nome}: informe um valor em centavos maior que zero.`, "VALOR_INVALIDO");
  return v;
}
function dataNaoFutura(v: unknown, nome: string, hoje: string): string {
  if (!ehDataIso(v)) throw new LicencaErro(`${nome}: data inválida.`, "DATA_INVALIDA");
  if (v > hoje) throw new LicencaErro(`${nome} não pode ser futura.`, "DATA_FUTURA");
  return v;
}
function exigirConfirmacao(v: unknown): void {
  if (v !== true) throw new LicencaErro("Confirme explicitamente a operação para registrá-la.", "CONFIRMACAO_OBRIGATORIA");
}

async function registrar(
  tx: Tx,
  h: { entidade: "MULTA" | "RESTITUICAO"; id: string; assinaturaId: string; operacao: string; de: string | null; para: string | null; antes: Record<string, unknown> | null; depois: Record<string, unknown> | null; ator: Ator; justificativa?: string | null },
): Promise<void> {
  await tx.financeiroHistorico.create({
    data: {
      entidade: h.entidade,
      entidade_id: h.id,
      assinatura_id: h.assinaturaId,
      operacao: h.operacao,
      estado_anterior: h.de,
      estado_novo: h.para,
      valores_anteriores: (h.antes ?? undefined) as Prisma.InputJsonValue | undefined,
      valores_novos: (h.depois ?? undefined) as Prisma.InputJsonValue | undefined,
      ator_tipo: h.ator.tipo,
      ator_id: h.ator.id,
      justificativa: h.justificativa ?? null,
    },
  });
  if (h.ator.tipo === "ADMIN") {
    await registrarAuditoria({ evento: "FINANCEIRO_ACAO", administradorId: h.ator.id, detalhes: { operacao: h.operacao, entidade: h.entidade, registroId: h.id, assinaturaId: h.assinaturaId, estadoNovo: h.para } }, tx);
  }
}

// =============================================================================================================== multas

export interface ParcelaMulta {
  numero: number;
  vencimento: string;
  valorCentavos: number;
}

/** Chamado DENTRO da transação do pedido de rescisão antecipada: registra a multa calculada (pendente, nunca cobrada). */
export async function registrarMultaDoPedido(tx: Tx, p: { assinaturaId: string; organizacaoId: string; valorCentavos: number; dataCalculo: string; parcelas: ParcelaMulta[]; ator: Ator }): Promise<void> {
  if (p.valorCentavos <= 0) return; // sem multa, nada a controlar
  const existente = await tx.multaCancelamento.findUnique({ where: { assinatura_id: p.assinaturaId }, select: { id: true } });
  if (existente) return;
  const m = await tx.multaCancelamento.create({
    data: { assinatura_id: p.assinaturaId, organizacao_id: p.organizacaoId, valor_calculado_centavos: p.valorCentavos, data_calculo: paraDate(p.dataCalculo), parcelas: p.parcelas as unknown as Prisma.InputJsonValue },
  });
  await registrar(tx, { entidade: "MULTA", id: m.id, assinaturaId: p.assinaturaId, operacao: "MULTA_CALCULADA", de: null, para: "PENDENTE", antes: null, depois: { valorCalculadoCentavos: p.valorCentavos, dataCalculo: p.dataCalculo, parcelas: p.parcelas.map((x) => x.numero) }, ator: p.ator });
}

/** Chamado DENTRO da aprovação do cancelamento: grava o valor FINAL (recalculado com a data efetiva). Não cobra nada. */
export async function definirValorFinalDaMulta(tx: Tx, p: { assinaturaId: string; valorFinalCentavos: number; adminId: string }): Promise<void> {
  const [linha] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM multas_cancelamento WHERE assinatura_id = ${p.assinaturaId}::uuid FOR UPDATE`;
  if (!linha) return;
  const m = await tx.multaCancelamento.findUniqueOrThrow({ where: { id: linha.id } });
  if (m.valor_final_centavos !== null) return;
  const final = Math.max(0, Math.trunc(p.valorFinalCentavos));
  const estado = final === 0 ? "SEM_VALOR" : "PENDENTE";
  await tx.multaCancelamento.update({ where: { id: m.id }, data: { valor_final_centavos: final, tratada_em: new Date(), tratada_por: p.adminId, estado } });
  await registrar(tx, { entidade: "MULTA", id: m.id, assinaturaId: m.assinatura_id, operacao: "MULTA_TRATADA", de: m.estado, para: estado, antes: { valorFinalCentavos: null }, depois: { valorFinalCentavos: final, valorCalculadoCentavos: m.valor_calculado_centavos }, ator: { tipo: "ADMIN", id: p.adminId } });
}

export interface RecebimentoMulta {
  id: string;
  valorCentavos: number;
  recebidoEm: string;
  registradoPor: string | null;
  comprovanteRef: string | null;
  observacao: string | null;
  registradoEm: string;
}
export interface LinhaMulta {
  id: string;
  assinaturaId: string;
  organizacao: string;
  estado: "PENDENTE" | "RECEBIDA" | "PERDOADA" | "SEM_VALOR";
  /** PENDENTE_DE_TRATAMENTO: ainda não há valor final; AGUARDANDO_RECEBIMENTO: tratada e em aberto. */
  situacao: "PENDENTE_DE_TRATAMENTO" | "AGUARDANDO_RECEBIMENTO" | "RECEBIDA" | "PERDOADA" | "SEM_VALOR";
  valorCalculadoCentavos: number;
  dataCalculo: string;
  parcelas: ParcelaMulta[];
  valorFinalCentavos: number | null;
  tratadaEm: string | null;
  tratadaPor: string | null;
  recebidoCentavos: number;
  perdoadoCentavos: number;
  saldoCentavos: number | null;
  perdoadaEm: string | null;
  dataPerdao: string | null;
  perdoadaPor: string | null;
  justificativaPerdao: string | null;
  recebimentos: RecebimentoMulta[];
}

export interface RecebimentoEntrada {
  multaId: string;
  adminId: string;
  valorCentavos: number;
  recebidoEm: string;
  comprovanteRef?: string | null;
  observacao?: string | null;
  /** Chave de idempotência gerada pela tela: o mesmo envio repetido não grava duas vezes. */
  chave: string;
  confirmar: boolean;
}

export async function registrarRecebimentoMulta(p: RecebimentoEntrada, agora = new Date()): Promise<{ repetido: boolean; estado: string; saldoCentavos: number; recebidoCentavos: number }> {
  exigirConfirmacao(p.confirmar);
  const hoje = hojeLocal(agora);
  const valor = centavos(p.valorCentavos, "Valor recebido");
  const recebidoEm = dataNaoFutura(p.recebidoEm, "Data do recebimento", hoje);
  const chave = texto(p.chave, "a chave da operação", 8, 80)!;
  const comprovante = texto(p.comprovanteRef, "o comprovante", 0, MAX_REF, false);
  const obs = texto(p.observacao, "a observação", 0, MAX_TEXTO, false);

  return prisma.$transaction(async (tx) => {
    const [linha] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM multas_cancelamento WHERE id = ${String(p.multaId)}::uuid FOR UPDATE`.catch(() => []);
    if (!linha) throw new LicencaErro("Multa não encontrada.", "MULTA_INEXISTENTE");
    const m = await tx.multaCancelamento.findUniqueOrThrow({ where: { id: linha.id } });
    const repetido = await tx.multaRecebimento.findUnique({ where: { multa_id_chave: { multa_id: m.id, chave } }, select: { id: true } });
    if (repetido) return { repetido: true, estado: m.estado, saldoCentavos: (m.valor_final_centavos ?? 0) - m.recebido_centavos - m.perdoado_centavos, recebidoCentavos: m.recebido_centavos };
    if (m.estado !== "PENDENTE") throw new LicencaErro("Esta multa já está encerrada (recebida, perdoada ou sem valor) e não pode mais ser alterada.", "MULTA_ENCERRADA");
    if (m.valor_final_centavos === null) throw new LicencaErro("A multa ainda não foi tratada (cancelamento não aprovado): não há valor final para receber.", "MULTA_NAO_TRATADA");
    if (recebidoEm < iso(m.data_calculo)) throw new LicencaErro("A data do recebimento é anterior ao cálculo da multa.", "DATA_ANTERIOR_AO_CALCULO");
    const saldo = m.valor_final_centavos - m.recebido_centavos - m.perdoado_centavos;
    if (valor > saldo) throw new LicencaErro(`O valor excede o saldo pendente da multa (${saldo} centavos).`, "VALOR_EXCEDE_SALDO");

    await tx.multaRecebimento.create({ data: { multa_id: m.id, valor_centavos: valor, recebido_em: paraDate(recebidoEm), registrado_por: p.adminId, comprovante_ref: comprovante, observacao: obs, chave } });
    const novoRecebido = m.recebido_centavos + valor;
    const quitada = novoRecebido === m.valor_final_centavos;
    const estado = quitada ? "RECEBIDA" : "PENDENTE";
    await tx.multaCancelamento.update({ where: { id: m.id }, data: { recebido_centavos: novoRecebido, estado } });
    await registrar(tx, {
      entidade: "MULTA",
      id: m.id,
      assinaturaId: m.assinatura_id,
      operacao: quitada ? "MULTA_RECEBIDA" : "MULTA_RECEBIMENTO_PARCIAL",
      de: m.estado,
      para: estado,
      antes: { recebidoCentavos: m.recebido_centavos, saldoCentavos: saldo },
      depois: { recebidoCentavos: novoRecebido, saldoCentavos: saldo - valor, valorRecebidoCentavos: valor, recebidoEm, comprovante: comprovante ?? null },
      ator: { tipo: "ADMIN", id: p.adminId },
      justificativa: obs,
    });
    return { repetido: false, estado, saldoCentavos: saldo - valor, recebidoCentavos: novoRecebido };
  });
}

export async function perdoarMulta(p: { multaId: string; adminId: string; justificativa: string; dataPerdao?: string | null; confirmar: boolean }, agora = new Date()): Promise<{ perdoadoCentavos: number }> {
  exigirConfirmacao(p.confirmar);
  const hoje = hojeLocal(agora);
  const justificativa = texto(p.justificativa, "a justificativa do perdão", 10)!;
  const data = p.dataPerdao ? dataNaoFutura(p.dataPerdao, "Data do perdão", hoje) : hoje;
  return prisma.$transaction(async (tx) => {
    const [linha] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM multas_cancelamento WHERE id = ${String(p.multaId)}::uuid FOR UPDATE`.catch(() => []);
    if (!linha) throw new LicencaErro("Multa não encontrada.", "MULTA_INEXISTENTE");
    const m = await tx.multaCancelamento.findUniqueOrThrow({ where: { id: linha.id } });
    if (m.estado !== "PENDENTE") throw new LicencaErro("Esta multa já está encerrada (recebida, perdoada ou sem valor) e não pode mais ser alterada.", "MULTA_ENCERRADA");
    if (m.valor_final_centavos === null) throw new LicencaErro("A multa ainda não foi tratada (cancelamento não aprovado).", "MULTA_NAO_TRATADA");
    const saldo = m.valor_final_centavos - m.recebido_centavos - m.perdoado_centavos;
    await tx.multaCancelamento.update({ where: { id: m.id }, data: { perdoado_centavos: saldo, estado: "PERDOADA", perdoada_em: new Date(), data_perdao: paraDate(data), perdoada_por: p.adminId, justificativa_perdao: justificativa } });
    await registrar(tx, { entidade: "MULTA", id: m.id, assinaturaId: m.assinatura_id, operacao: "MULTA_PERDOADA", de: m.estado, para: "PERDOADA", antes: { perdoadoCentavos: 0, saldoCentavos: saldo, recebidoCentavos: m.recebido_centavos }, depois: { perdoadoCentavos: saldo, saldoCentavos: 0, dataPerdao: data }, ator: { tipo: "ADMIN", id: p.adminId }, justificativa });
    return { perdoadoCentavos: saldo };
  });
}

// ======================================================================================================== restituições

export type OrigemRestituicao = "DESCONTINUACAO" | "ARREPENDIMENTO" | "OUTRO";

/** Chamado DENTRO da transação do pedido de arrependimento: abre a restituição PENDENTE do que já foi pago (nada é devolvido aqui). */
export async function abrirRestituicaoDeArrependimento(
  tx: Tx,
  p: { assinaturaId: string; organizacaoId: string; pagoCentavos: number; datas: DatasDoArrependimento; motivo: string; usuarioId: string | null },
): Promise<void> {
  if (p.pagoCentavos <= 0) return;
  const viva = await tx.restituicao.findFirst({ where: { assinatura_id: p.assinaturaId, origem: "ARREPENDIMENTO", estado: { not: "CANCELADA" } }, select: { id: true } });
  if (viva) return;
  const r = await tx.restituicao.create({
    data: {
      assinatura_id: p.assinaturaId,
      organizacao_id: p.organizacaoId,
      origem: "ARREPENDIMENTO",
      motivo: `Direito de arrependimento solicitado pelo cliente: ${p.motivo}`.slice(0, 500),
      valor_calculado_centavos: p.pagoCentavos,
      solicitada_em: new Date(),
      solicitada_por_tipo: "CLIENTE",
      solicitada_por: p.usuarioId,
      detalhes: {
        regra: "total dos pagamentos confirmados; sem multa",
        marcoInicial: MARCO_ARREPENDIMENTO.referencia,
        marcoUsado: marcoDoArrependimento(p.datas),
        validacaoJuridica: MARCO_ARREPENDIMENTO.validacaoJuridica,
        datasParaAnalise: p.datas,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  await registrar(tx, { entidade: "RESTITUICAO", id: r.id, assinaturaId: p.assinaturaId, operacao: "RESTITUICAO_SOLICITADA", de: null, para: "PENDENTE", antes: null, depois: { origem: "ARREPENDIMENTO", valorCalculadoCentavos: p.pagoCentavos, validacaoJuridica: MARCO_ARREPENDIMENTO.validacaoJuridica }, ator: { tipo: "CLIENTE", id: p.usuarioId } });
}

/** Abre a restituição da DESCONTINUAÇÃO a partir do cálculo (integral por mensalidade, sem proporcional). Idempotente. */
export async function abrirRestituicaoDeDescontinuacao(p: { assinaturaId: string; dataEncerramento: string; adminId: string }): Promise<{ id: string; repetido: boolean; valorCalculadoCentavos: number }> {
  const calc = await calcularDescontinuacaoDaAssinatura({ assinaturaId: p.assinaturaId, dataEncerramento: p.dataEncerramento, adminId: p.adminId });
  if (calc.totalRestituirCentavos <= 0) throw new LicencaErro("Não há mensalidade paga por período que deixará de ser disponibilizado: nada a restituir.", "NADA_A_RESTITUIR");
  return prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, p.assinaturaId);
    const a = await tx.assinatura.findUnique({ where: { id: p.assinaturaId }, select: { id: true, organizacao_id: true } });
    if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    const viva = await tx.restituicao.findFirst({ where: { assinatura_id: a.id, origem: "DESCONTINUACAO", estado: { not: "CANCELADA" } } });
    if (viva) return { id: viva.id, repetido: true, valorCalculadoCentavos: viva.valor_calculado_centavos };
    const r = await tx.restituicao.create({
      data: {
        assinatura_id: a.id,
        organizacao_id: a.organizacao_id,
        origem: "DESCONTINUACAO",
        motivo: `Descontinuação do serviço pela SYSGC (encerramento em ${p.dataEncerramento}): restituição integral das mensalidades pagas por períodos não disponibilizados`,
        valor_calculado_centavos: calc.totalRestituirCentavos,
        solicitada_em: new Date(),
        solicitada_por_tipo: "ADMIN",
        solicitada_por: p.adminId,
        detalhes: { dataEncerramento: p.dataEncerramento, restituir: calc.restituir.map((x) => ({ numero: x.numero, vencimento: x.vencimento, valorCentavos: x.valorCentavos })), proporcionalPorDia: false, multaCentavos: 0, indenizacaoCentavos: 0 } as unknown as Prisma.InputJsonValue,
      },
    });
    await registrar(tx, { entidade: "RESTITUICAO", id: r.id, assinaturaId: a.id, operacao: "RESTITUICAO_SOLICITADA", de: null, para: "PENDENTE", antes: null, depois: { origem: "DESCONTINUACAO", valorCalculadoCentavos: calc.totalRestituirCentavos, parcelas: calc.restituir.map((x) => x.numero) }, ator: { tipo: "ADMIN", id: p.adminId } });
    return { id: r.id, repetido: false, valorCalculadoCentavos: calc.totalRestituirCentavos };
  });
}

/** Outros motivos justificáveis: limitado ao total JÁ PAGO (confirmado) da assinatura; idempotente pela chave. */
export async function abrirRestituicaoManual(p: { assinaturaId: string; adminId: string; valorCentavos: number; motivo: string; chave: string; confirmar: boolean }): Promise<{ id: string; repetido: boolean }> {
  exigirConfirmacao(p.confirmar);
  const valor = centavos(p.valorCentavos, "Valor da restituição");
  const motivo = texto(p.motivo, "o motivo", 10)!;
  const chave = texto(p.chave, "a chave da operação", 8, 80)!;
  return prisma.$transaction(async (tx) => {
    await travarAssinatura(tx, String(p.assinaturaId));
    const a = await tx.assinatura.findUnique({ where: { id: String(p.assinaturaId) }, select: { id: true, organizacao_id: true } });
    if (!a) throw new LicencaErro("Assinatura não encontrada.", "ASSINATURA_INEXISTENTE");
    const existente = await tx.restituicao.findUnique({ where: { chave }, select: { id: true, assinatura_id: true } });
    if (existente) {
      if (existente.assinatura_id !== a.id) throw new LicencaErro("Chave de operação já usada.", "CHAVE_EM_USO");
      return { id: existente.id, repetido: true };
    }
    const pago = (await tx.cobranca.aggregate({ where: { assinatura_id: a.id, status: "CONFIRMADA" }, _sum: { valor_centavos: true } }))._sum.valor_centavos ?? 0;
    const jaAberto = (await tx.restituicao.aggregate({ where: { assinatura_id: a.id, estado: { not: "CANCELADA" } }, _sum: { valor_calculado_centavos: true } }))._sum.valor_calculado_centavos ?? 0;
    if (valor > pago - jaAberto) throw new LicencaErro("O valor excede o total pago ainda não coberto por outras restituições desta assinatura.", "VALOR_EXCEDE_PAGO");
    const r = await tx.restituicao.create({
      data: { assinatura_id: a.id, organizacao_id: a.organizacao_id, origem: "OUTRO", motivo, valor_calculado_centavos: valor, solicitada_em: new Date(),
        solicitada_por_tipo: "ADMIN", solicitada_por: p.adminId, chave, detalhes: { pagoConfirmadoCentavos: pago } as Prisma.InputJsonValue },
    });
    await registrar(tx, { entidade: "RESTITUICAO", id: r.id, assinaturaId: a.id, operacao: "RESTITUICAO_SOLICITADA", de: null, para: "PENDENTE", antes: null, depois: { origem: "OUTRO", valorCalculadoCentavos: valor }, ator: { tipo: "ADMIN", id: p.adminId }, justificativa: motivo });
    return { id: r.id, repetido: false };
  });
}

async function travarRestituicao(tx: Tx, id: string) {
  const [linha] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM restituicoes WHERE id = ${String(id)}::uuid FOR UPDATE`.catch(() => []);
  if (!linha) throw new LicencaErro("Restituição não encontrada.", "RESTITUICAO_INEXISTENTE");
  return tx.restituicao.findUniqueOrThrow({ where: { id: linha.id } });
}

export async function aprovarRestituicao(p: { id: string; adminId: string; valorAprovadoCentavos: number; justificativa?: string | null; confirmar: boolean }): Promise<void> {
  exigirConfirmacao(p.confirmar);
  const valor = centavos(p.valorAprovadoCentavos, "Valor aprovado");
  const just = texto(p.justificativa, "a justificativa", 10, MAX_TEXTO, false);
  await prisma.$transaction(async (tx) => {
    const r = await travarRestituicao(tx, p.id);
    if (r.estado !== "PENDENTE") throw new LicencaErro("Só uma restituição PENDENTE pode ser aprovada.", "ESTADO_INVALIDO");
    if (valor > r.valor_calculado_centavos) throw new LicencaErro("O valor aprovado não pode exceder o valor calculado.", "VALOR_EXCEDE_CALCULADO");
    if (valor < r.valor_calculado_centavos && !just) throw new LicencaErro("Aprovar valor menor que o calculado exige justificativa (mínimo 10 caracteres).", "JUSTIFICATIVA_OBRIGATORIA");
    await tx.restituicao.update({ where: { id: r.id }, data: { estado: "APROVADA", valor_aprovado_centavos: valor, aprovada_em: new Date(), aprovada_por: p.adminId, justificativa: just } });
    await registrar(tx, { entidade: "RESTITUICAO", id: r.id, assinaturaId: r.assinatura_id, operacao: "RESTITUICAO_APROVADA", de: "PENDENTE", para: "APROVADA", antes: { valorAprovadoCentavos: null }, depois: { valorAprovadoCentavos: valor, valorCalculadoCentavos: r.valor_calculado_centavos }, ator: { tipo: "ADMIN", id: p.adminId }, justificativa: just });
  });
}

export async function executarRestituicao(
  p: { id: string; adminId: string; valorRestituidoCentavos: number; executadaEm: string; comprovanteRef?: string | null; observacoes?: string | null; confirmar: boolean },
  agora = new Date(),
): Promise<void> {
  exigirConfirmacao(p.confirmar);
  const hoje = hojeLocal(agora);
  const valor = centavos(p.valorRestituidoCentavos, "Valor restituído");
  const data = dataNaoFutura(p.executadaEm, "Data da execução", hoje);
  const comp = texto(p.comprovanteRef, "o comprovante", 0, MAX_REF, false);
  const obs = texto(p.observacoes, "as observações", 0, MAX_TEXTO, false);
  await prisma.$transaction(async (tx) => {
    const r = await travarRestituicao(tx, p.id);
    if (r.estado === "EXECUTADA") throw new LicencaErro("Esta restituição já foi executada: não é possível executar duas vezes.", "JA_EXECUTADA");
    if (r.estado !== "APROVADA") throw new LicencaErro("Só uma restituição APROVADA pode ser registrada como executada.", "ESTADO_INVALIDO");
    if (valor > (r.valor_aprovado_centavos ?? 0)) throw new LicencaErro("O valor restituído não pode exceder o valor aprovado.", "VALOR_EXCEDE_APROVADO");
    if (data < iso(r.solicitada_em)) throw new LicencaErro("A data da execução é anterior à solicitação.", "DATA_ANTERIOR_A_SOLICITACAO");
    await tx.restituicao.update({ where: { id: r.id }, data: { estado: "EXECUTADA", valor_restituido_centavos: valor, executada_em: paraDate(data), executada_registrada_em: new Date(), executada_por: p.adminId, comprovante_ref: comp, observacoes: obs } });
    await registrar(tx, { entidade: "RESTITUICAO", id: r.id, assinaturaId: r.assinatura_id, operacao: "RESTITUICAO_EXECUTADA", de: "APROVADA", para: "EXECUTADA", antes: { valorAprovadoCentavos: r.valor_aprovado_centavos, valorRestituidoCentavos: null }, depois: { valorRestituidoCentavos: valor, executadaEm: data, comprovante: comp ?? null, restituiuMenosQueAprovado: valor < (r.valor_aprovado_centavos ?? 0) }, ator: { tipo: "ADMIN", id: p.adminId }, justificativa: obs });
  });
}

export async function cancelarRestituicao(p: { id: string; adminId: string; justificativa: string; confirmar: boolean }): Promise<void> {
  exigirConfirmacao(p.confirmar);
  const just = texto(p.justificativa, "a justificativa", 10)!;
  await prisma.$transaction(async (tx) => {
    const r = await travarRestituicao(tx, p.id);
    if (r.estado !== "PENDENTE" && r.estado !== "APROVADA") throw new LicencaErro("Só uma restituição PENDENTE ou APROVADA pode ser cancelada.", "ESTADO_INVALIDO");
    await tx.restituicao.update({ where: { id: r.id }, data: { estado: "CANCELADA", cancelada_em: new Date(), cancelada_por: p.adminId, justificativa: just } });
    await registrar(tx, { entidade: "RESTITUICAO", id: r.id, assinaturaId: r.assinatura_id, operacao: "RESTITUICAO_CANCELADA", de: r.estado, para: "CANCELADA", antes: { valorAprovadoCentavos: r.valor_aprovado_centavos }, depois: null, ator: { tipo: "ADMIN", id: p.adminId }, justificativa: just });
  });
}

// ================================================================================================================ leitura

export interface LinhaRestituicao {
  id: string;
  assinaturaId: string;
  organizacao: string;
  origem: OrigemRestituicao;
  motivo: string;
  estado: "PENDENTE" | "APROVADA" | "EXECUTADA" | "CANCELADA";
  valorCalculadoCentavos: number;
  valorAprovadoCentavos: number | null;
  valorRestituidoCentavos: number | null;
  solicitadaEm: string;
  solicitadaPorTipo: string;
  aprovadaEm: string | null;
  aprovadaPor: string | null;
  executadaEm: string | null;
  executadaPor: string | null;
  canceladaEm: string | null;
  canceladaPor: string | null;
  justificativa: string | null;
  observacoes: string | null;
  comprovanteRef: string | null;
  /** Só para o arrependimento: o marco inicial do prazo ainda aguarda validação jurídica. */
  pendenteValidacaoJuridica: boolean;
  datasParaAnalise: Record<string, unknown> | null;
}
export interface LinhaHistoricoFinanceiro {
  id: string;
  entidade: "MULTA" | "RESTITUICAO";
  registroId: string;
  assinaturaId: string;
  operacao: string;
  estadoAnterior: string | null;
  estadoNovo: string | null;
  valoresAnteriores: unknown;
  valoresNovos: unknown;
  ator: string;
  justificativa: string | null;
  em: string;
}

export async function listarControleFinanceiro(limiteHistorico = 200): Promise<{ multas: LinhaMulta[]; restituicoes: LinhaRestituicao[]; historico: LinhaHistoricoFinanceiro[] }> {
  const [multas, rests, hist, admins] = await Promise.all([
    prisma.multaCancelamento.findMany({ orderBy: { created_at: "desc" }, include: { organizacao: { select: { nome: true } }, recebimentos: { orderBy: { created_at: "asc" } } } }),
    prisma.restituicao.findMany({ orderBy: { created_at: "desc" }, include: { organizacao: { select: { nome: true } } } }),
    prisma.financeiroHistorico.findMany({ orderBy: { created_at: "desc" }, take: Math.min(Math.max(limiteHistorico, 1), 500) }),
    prisma.administradorPlataforma.findMany({ select: { id: true, nome: true } }),
  ]);
  const nome = (id: string | null) => (id ? admins.find((a) => a.id === id)?.nome ?? "administrador removido" : null);
  return {
    multas: multas.map((m) => {
      const saldo = m.valor_final_centavos === null ? null : m.valor_final_centavos - m.recebido_centavos - m.perdoado_centavos;
      return {
        id: m.id,
        assinaturaId: m.assinatura_id,
        organizacao: m.organizacao.nome,
        estado: m.estado as LinhaMulta["estado"],
        situacao: m.estado === "PENDENTE" ? (m.valor_final_centavos === null ? "PENDENTE_DE_TRATAMENTO" : "AGUARDANDO_RECEBIMENTO") : (m.estado as LinhaMulta["situacao"]),
        valorCalculadoCentavos: m.valor_calculado_centavos,
        dataCalculo: iso(m.data_calculo),
        parcelas: m.parcelas as unknown as ParcelaMulta[],
        valorFinalCentavos: m.valor_final_centavos,
        tratadaEm: m.tratada_em ? m.tratada_em.toISOString() : null,
        tratadaPor: nome(m.tratada_por),
        recebidoCentavos: m.recebido_centavos,
        perdoadoCentavos: m.perdoado_centavos,
        saldoCentavos: saldo,
        perdoadaEm: m.perdoada_em ? m.perdoada_em.toISOString() : null,
        dataPerdao: m.data_perdao ? iso(m.data_perdao) : null,
        perdoadaPor: nome(m.perdoada_por),
        justificativaPerdao: m.justificativa_perdao,
        recebimentos: m.recebimentos.map((r) => ({ id: r.id, valorCentavos: r.valor_centavos, recebidoEm: iso(r.recebido_em), registradoPor: nome(r.registrado_por), comprovanteRef: r.comprovante_ref, observacao: r.observacao, registradoEm: r.created_at.toISOString() })),
      };
    }),
    restituicoes: rests.map((r) => {
      const d = (r.detalhes ?? null) as Record<string, unknown> | null;
      return {
        id: r.id,
        assinaturaId: r.assinatura_id,
        organizacao: r.organizacao.nome,
        origem: r.origem as OrigemRestituicao,
        motivo: r.motivo,
        estado: r.estado as LinhaRestituicao["estado"],
        valorCalculadoCentavos: r.valor_calculado_centavos,
        valorAprovadoCentavos: r.valor_aprovado_centavos,
        valorRestituidoCentavos: r.valor_restituido_centavos,
        solicitadaEm: r.solicitada_em.toISOString(),
        solicitadaPorTipo: r.solicitada_por_tipo,
        aprovadaEm: r.aprovada_em ? r.aprovada_em.toISOString() : null,
        aprovadaPor: nome(r.aprovada_por),
        executadaEm: r.executada_em ? iso(r.executada_em) : null,
        executadaPor: nome(r.executada_por),
        canceladaEm: r.cancelada_em ? r.cancelada_em.toISOString() : null,
        canceladaPor: nome(r.cancelada_por),
        justificativa: r.justificativa,
        observacoes: r.observacoes,
        comprovanteRef: r.comprovante_ref,
        pendenteValidacaoJuridica: r.origem === "ARREPENDIMENTO" && d?.validacaoJuridica === MARCO_ARREPENDIMENTO.validacaoJuridica,
        datasParaAnalise: (d?.datasParaAnalise as Record<string, unknown> | undefined) ?? null,
      };
    }),
    historico: hist.map((h) => ({
      id: h.id,
      entidade: h.entidade as "MULTA" | "RESTITUICAO",
      registroId: h.entidade_id,
      assinaturaId: h.assinatura_id,
      operacao: h.operacao,
      estadoAnterior: h.estado_anterior,
      estadoNovo: h.estado_novo,
      valoresAnteriores: h.valores_anteriores,
      valoresNovos: h.valores_novos,
      ator: h.ator_tipo === "ADMIN" ? nome(h.ator_id) ?? "administrador removido" : h.ator_tipo === "CLIENTE" ? "Cliente" : "Sistema",
      justificativa: h.justificativa,
      em: h.created_at.toISOString(),
    })),
  };
}
