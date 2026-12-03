/**
 * ADESÃO OBRIGATÓRIA — regra pura (sem banco, sem relógio): decide, a partir do que o servidor leu, em que situação está o
 * cliente que ainda não contratou. Prazo de CINCO DIAS CORRIDOS contados da primeira apresentação da exigência (persistida
 * no banco; nunca reinicia). Cortesia administrativa só ADIA o limite, sem apagar o prazo original.
 *
 * Isto NÃO é a tolerância de inadimplência (7 dias, lib/licenca/politica.ts): aquela vale para quem JÁ contratou e atrasou
 * uma parcela; esta vale para quem ainda não contratou.
 */

export const DIAS_PRAZO_ADESAO = 5;
export const MS_DIA = 24 * 60 * 60 * 1000;
export const CORTESIA_ADESAO_MIN_DIAS = 1;
export const CORTESIA_ADESAO_MAX_DIAS = 365;

export type SituacaoAdesao =
  /** Política desligada (ADESAO_OBRIGATORIA_ATIVA ausente) ou contratação real fechada: nada é exigido nem contado. */
  | "INATIVA"
  /** Pagamento confirmado: não há mais exigência. */
  | "CONTRATADA"
  /** Cortesia administrativa vigente: a obrigação de contratar está suspensa até o limite. */
  | "CORTESIA_INICIAL"
  /** Exigência ainda não apresentada: o prazo começa agora (o servidor grava o início). */
  | "PRAZO_NAO_INICIADO"
  | "EM_PRAZO"
  /** Pagamento do Checkout informado pelo Asaas e ainda sem contrato: não se suspende quem pagou. */
  | "PAGAMENTO_EM_CONFIRMACAO"
  | "SUSPENSA_FALTA_CONTRATACAO";

export interface EntradaAdesao {
  ativa: boolean;
  contratado: boolean;
  pagamentoEmConfirmacao: boolean;
  /** Prazo original (exigida_em + 5 dias); nulo = ainda não iniciado. */
  prazoOriginalAte: Date | null;
  /** Maior limite resultante das cortesias de adesão; nulo = nenhuma. */
  cortesiaAte: Date | null;
  agora: Date;
}

export interface ResultadoAdesao {
  situacao: SituacaoAdesao;
  /** true = acesso operacional suspenso por falta de contratação. */
  bloqueado: boolean;
  /** true = mostrar o modal obrigatório de contratação (em prazo, sem cortesia e sem contratar). */
  exibirModal: boolean;
  /** true = o servidor deve gravar o início do prazo agora. */
  deveIniciar: boolean;
  prazoOriginalAte: Date | null;
  /** Limite efetivo = maior entre o prazo original e a cortesia. */
  prazoEfetivoAte: Date | null;
  prorrogado: boolean;
  /** Tempo restante em ms até o limite efetivo (0 quando vencido; nulo quando não se aplica). */
  restanteMs: number | null;
  /** Dias restantes arredondados PARA CIMA (o último dia conta como 1). */
  diasRestantes: number | null;
}

export const somarDias = (d: Date, dias: number): Date => new Date(d.getTime() + dias * MS_DIA);
export const prazoDaAdesao = (exigidaEm: Date): Date => somarDias(exigidaEm, DIAS_PRAZO_ADESAO);

const maior = (a: Date | null, b: Date | null): Date | null => (a && b ? (a.getTime() >= b.getTime() ? a : b) : (a ?? b));

export function avaliarAdesao(e: EntradaAdesao): ResultadoAdesao {
  const base = { prazoOriginalAte: e.prazoOriginalAte, prazoEfetivoAte: null as Date | null, prorrogado: false, restanteMs: null as number | null, diasRestantes: null as number | null, deveIniciar: false, exibirModal: false, bloqueado: false };
  if (!e.ativa) return { ...base, situacao: "INATIVA" };
  if (e.contratado) return { ...base, situacao: "CONTRATADA" };

  const efetivo = maior(e.prazoOriginalAte, e.cortesiaAte);
  const prorrogado = Boolean(e.prazoOriginalAte && e.cortesiaAte && e.cortesiaAte.getTime() > e.prazoOriginalAte.getTime());
  const comTempo = (limite: Date) => {
    const restanteMs = Math.max(0, limite.getTime() - e.agora.getTime());
    return { prazoEfetivoAte: limite, prorrogado, restanteMs, diasRestantes: Math.ceil(restanteMs / MS_DIA) };
  };

  if (e.cortesiaAte && e.cortesiaAte.getTime() > e.agora.getTime()) {
    return { ...base, ...comTempo(efetivo as Date), situacao: "CORTESIA_INICIAL" };
  }
  if (!e.prazoOriginalAte) {
    // Não iniciado: o prazo nasce AGORA. O resultado já descreve esse prazo para a primeira tela.
    return { ...base, ...comTempo(prazoDaAdesao(e.agora)), situacao: "PRAZO_NAO_INICIADO", deveIniciar: true, exibirModal: !e.pagamentoEmConfirmacao };
  }
  if (e.pagamentoEmConfirmacao) return { ...base, ...comTempo(efetivo as Date), situacao: "PAGAMENTO_EM_CONFIRMACAO" };
  if (e.agora.getTime() < (efetivo as Date).getTime()) return { ...base, ...comTempo(efetivo as Date), situacao: "EM_PRAZO", exibirModal: true };
  return { ...base, ...comTempo(efetivo as Date), situacao: "SUSPENSA_FALTA_CONTRATACAO", bloqueado: true };
}

export const MENSAGEM_ADESAO_SUSPENSA = "Acesso operacional suspenso: o prazo para contratar o sistema terminou. Seus dados estão preservados. Conclua a contratação na tela Assinatura para voltar a operar.";

export function mensagemAdesaoEmPrazo(diasRestantes: number): string {
  const quando = diasRestantes <= 1 ? "termina hoje ou amanhã" : `termina em ${diasRestantes} dias`;
  return `Contratação obrigatória: o prazo para contratar ${quando}. Depois dele o acesso operacional (PDV, vendas, estoque) é suspenso. Seus dados ficam preservados.`;
}
