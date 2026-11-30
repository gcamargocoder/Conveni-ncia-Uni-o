import { somarMeses } from "./cronograma";

/**
 * Regras contratuais dos DOIS planos. Ambos têm contrato inicial de 12 meses.
 *
 * Códigos internos (mantidos para não exigir migration; os constraints do banco os fixam):
 *   "ANUAL"  = Plano A — ANUAL FECHADO: 12 parcelas e o contrato TERMINA. Nunca cria a 13ª cobrança; continuar exige
 *              aceite expresso de um novo contrato (renovação nunca é automática).
 *   "MENSAL" = Plano B — ANUAL COM RECORRÊNCIA CONTÍNUA: prazo mínimo de 12 meses e, cumprido, a recorrência segue
 *              sozinha, mês a mês, até o cliente cancelar. O nome interno "MENSAL" refere-se à periodicidade da cobrança.
 *
 * ÂNCORA DO CALENDÁRIO: a data da contratação (`contratos.inicio`, dia civil de America/Sao_Paulo). A primeira parcela vence
 * nesse dia e cada vencimento é calculado a partir DELA (nunca do vencimento anterior), com último dia do mês quando o mês
 * não tem o dia da âncora. O prazo mínimo do Plano B também deriva dela (âncora + 12 meses): nada é gravado a mais.
 */

export const MESES_PRAZO_MINIMO = 12;

export type CodigoPlano = "ANUAL" | "MENSAL";

export const ROTULO_PLANO: Record<CodigoPlano, { nome: string; descricao: string }> = {
  ANUAL: {
    nome: "Plano anual fechado",
    descricao: "Contrato de 12 meses, em 12 mensalidades. Ao fim da 12ª o contrato termina; para continuar, você aceita um novo contrato.",
  },
  MENSAL: {
    nome: "Plano anual com recorrência contínua",
    descricao: "Prazo mínimo de 12 meses. Depois disso a cobrança mensal continua sozinha até você cancelar.",
  },
};

export const rotuloDoPlano = (codigo: string): string => ROTULO_PLANO[codigo as CodigoPlano]?.nome ?? codigo;

/** Fim do prazo mínimo de 12 meses (âncora + 12 meses): a partir DESTE dia o Plano B pode ser cancelado. */
export const prazoMinimoAte = (ancora: string): string => somarMeses(ancora, MESES_PRAZO_MINIMO);

/** Plano B: o prazo mínimo já foi cumprido em `hoje`? (cancelamento voluntário só a partir daí) */
export const prazoMinimoCumprido = (ancora: string, hoje: string): boolean => hoje >= prazoMinimoAte(ancora);
