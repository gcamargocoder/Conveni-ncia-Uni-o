import { diferencaDias, somarDiasIso } from "./cronograma";
import { dataBR, DIAS_TOLERANCIA } from "./politica";

/**
 * REGULARIZAÇÃO DA RECORRÊNCIA INTERROMPIDA. Funções PURAS, em dias civis de America/Sao_Paulo (o chamador passa `hoje` já convertido).
 *
 * Quando o Asaas informa que a recorrência acabou (SUBSCRIPTION_DELETED / SUBSCRIPTION_INACTIVATED) sem que nós a tenhamos encerrado,
 * começa um prazo de regularização de 7 dias corridos, na mesma convenção da tolerância de inadimplência:
 *   dia 0 (o da interrupção)  → acesso liberado, 1º aviso
 *   dias 1 a 7                → acesso liberado, um aviso por dia, com a data final
 *   a partir do dia 8         → acesso SUSPENSO
 * Ex.: interrupção no dia 10 → liberado até o dia 17 (inclusive) → suspensão no dia 18.
 * O prazo é o mesmo da tolerância (DIAS_TOLERANCIA): uma única regra comercial de 7 dias corridos.
 */

export const DIAS_REGULARIZACAO = DIAS_TOLERANCIA;

export interface PrazoRegularizacao {
  inicio: string;
  /** Último dia (inclusive) com acesso liberado. */
  ultimoDia: string;
  /** Primeiro dia de suspensão. */
  suspensaoEm: string;
}

export function prazoDaRegularizacao(inicio: string): PrazoRegularizacao {
  const ultimoDia = somarDiasIso(inicio, DIAS_REGULARIZACAO);
  return { inicio, ultimoDia, suspensaoEm: somarDiasIso(ultimoDia, 1) };
}

export type SituacaoRegularizacao = { fase: "NO_PRAZO"; dia: number; diasRestantes: number } | { fase: "VENCIDO"; diasAposPrazo: number };

/** `dia` = dias corridos desde a interrupção (0 = o próprio dia); `diasRestantes` = dias até a suspensão (1 = suspende amanhã). */
export function situacaoDaRegularizacao(inicio: string, hoje: string): SituacaoRegularizacao {
  const p = prazoDaRegularizacao(inicio);
  if (hoje > p.ultimoDia) return { fase: "VENCIDO", diasAposPrazo: diferencaDias(p.ultimoDia, hoje) };
  return { fase: "NO_PRAZO", dia: Math.max(diferencaDias(inicio, hoje), 0), diasRestantes: diferencaDias(hoje, p.suspensaoEm) };
}

export const chaveAvisoDiario = (interrupcaoId: string, hoje: string) => `regul:${interrupcaoId}:${hoje}`;
export const chaveSuspensao = (interrupcaoId: string) => `regul-susp:${interrupcaoId}`;
export const chaveAvisoPlataforma = (interrupcaoId: string) => `plat:regul:${interrupcaoId}`;
export const chaveSuspensaoPlataforma = (interrupcaoId: string) => `plat:regul-susp:${interrupcaoId}`;

/** Texto do aviso diário ao cliente: como regularizar e até quando. Não promete nada que o sistema não faça. */
export function mensagemAvisoDiario(inicio: string, hoje: string): { titulo: string; mensagem: string } {
  const p = prazoDaRegularizacao(inicio);
  const s = situacaoDaRegularizacao(inicio, hoje);
  const restantes = s.fase === "NO_PRAZO" ? s.diasRestantes : 0;
  const quando = restantes === 1 ? "O acesso será suspenso amanhã" : `Restam ${restantes} dia(s) até a suspensão do acesso`;
  return {
    titulo: restantes === 1 ? "Último dia para regularizar a cobrança" : "Regularize a cobrança recorrente",
    mensagem:
      `A cobrança recorrente automática da sua assinatura foi interrompida no Asaas em ${dataBR(inicio)}. Seu contrato e as parcelas continuam valendo e nada foi cancelado nem quitado. ` +
      `O acesso segue liberado até ${dataBR(p.ultimoDia)} e será suspenso em ${dataBR(p.suspensaoEm)} se a situação não for regularizada. ${quando}. ` +
      "Para regularizar, abra a tela Assinatura e pague a parcela em aberto pelo link da fatura; se não houver fatura disponível, ou se o cartão foi cancelado, recusado ou expirou, fale com o suporte para reativar a cobrança com um cartão válido. " +
      "O sistema nunca pede nem guarda o número do cartão.",
  };
}

export function mensagemSuspensao(inicio: string): { titulo: string; mensagem: string } {
  const p = prazoDaRegularizacao(inicio);
  return {
    titulo: "Acesso suspenso: recorrência não regularizada",
    mensagem: `O prazo de regularização da cobrança recorrente (${dataBR(inicio)} a ${dataBR(p.ultimoDia)}) terminou sem pagamento confirmado e o acesso operacional foi suspenso em ${dataBR(p.suspensaoEm)}. Seus dados, contrato, parcelas e histórico estão preservados. Pague a parcela em aberto pela tela Assinatura (ou fale com o suporte) e o acesso volta automaticamente.`,
  };
}
