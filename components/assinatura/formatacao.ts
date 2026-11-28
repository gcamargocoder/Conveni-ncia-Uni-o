/** Formatação pura para a tela de assinatura (datas são "YYYY-MM-DD" de calendário: nunca passam por Date/fuso). */

export function dataBr(iso: string | null | undefined): string {
  if (!iso) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

export function reais(centavos: number | null | undefined): string {
  if (centavos === null || centavos === undefined) return "—";
  return `R$ ${(centavos / 100).toFixed(2).replace(".", ",")}`;
}

export const ROTULO_ESTADO: Record<string, { texto: string; classe: string }> = {
  AGUARDANDO_PAGAMENTO: { texto: "Aguardando pagamento", classe: "bg-sky-50 text-sky-700 ring-sky-600/20" },
  ATIVA: { texto: "Ativa", classe: "bg-success-50 text-success-700 ring-success-600/20" },
  PROXIMA_DO_VENCIMENTO: { texto: "Próxima do vencimento", classe: "bg-sky-50 text-sky-700 ring-sky-600/20" },
  PAGAMENTO_PENDENTE: { texto: "Pagamento pendente", classe: "bg-warning-50 text-warning-700 ring-warning-600/20" },
  EM_TOLERANCIA: { texto: "Em tolerância", classe: "bg-warning-50 text-warning-700 ring-warning-600/20" },
  SUSPENSA: { texto: "Suspensa", classe: "bg-danger-50 text-danger-700 ring-danger-600/20" },
  CANCELADA: { texto: "Cancelada", classe: "bg-slate-100 text-slate-600 ring-slate-500/20" },
  ENCERRADA: { texto: "Encerrada", classe: "bg-slate-100 text-slate-600 ring-slate-500/20" },
};

export const ROTULO_SITUACAO_COBRANCA: Record<string, { texto: string; classe: string }> = {
  PAGA: { texto: "Paga", classe: "text-success-700" },
  PENDENTE: { texto: "A vencer", classe: "text-sky-700" },
  VENCIDA: { texto: "Vencida", classe: "text-danger-700" },
  RECUSADA: { texto: "Recusada", classe: "text-danger-700" },
  ESTORNADA: { texto: "Estornada", classe: "text-warning-700" },
  CANCELADA: { texto: "Cancelada", classe: "text-slate-500" },
};

/** Texto-base das condições. Sujeito à revisão comercial/jurídica ANTES da ativação em produção (ver LICENCIAMENTO.md). */
export const CONDICOES_CONTRATUAIS = [
  "Os dois planos têm contrato inicial de 12 meses. O vencimento mensal é sempre no dia em que o contrato foi celebrado (em meses sem esse dia, vence no último dia do mês e volta ao dia original no mês seguinte). A primeira mensalidade vence no dia da contratação.",
  "Plano anual fechado: 12 mensalidades. A 12ª mensalidade encerra o contrato e nenhuma nova cobrança é criada. Para continuar, você aceita expressamente um novo contrato: a renovação nunca é automática. Avisamos 30 dias antes do término e durante o último mês.",
  "Plano anual com recorrência contínua: prazo mínimo de 12 meses, sem possibilidade de cancelar a recorrência nesse período. Depois dos 12 meses a cobrança mensal continua automaticamente até você cancelar. O cancelamento interrompe só as cobranças futuras: contratos, parcelas, pagamentos e histórico são preservados, e o acesso segue até o fim do período já pago.",
  "Pagamento em atraso: no dia do vencimento a parcela vence normalmente. A partir do dia seguinte você tem 7 dias corridos de tolerância, com o sistema liberado e avisos com a data exata. Sem pagamento confirmado até o fim do sétimo dia, o acesso operacional é suspenso a partir do dia seguinte (vence dia 15: tolerância de 16 a 22, suspensão no dia 23). Se o cartão for recusado, cancelado ou expirar, é uma falha de pagamento: seu contrato continua vigente e a parcela segue pendente; atualize o cartão ou pague pelo link da fatura. A administração pode conceder um prazo adicional de cortesia, que não quita a parcela.",
  "Durante a suspensão você continua podendo entrar, consultar e pagar as cobranças, falar com o suporte e sair. Nenhum dado seu é apagado ou alterado, e as vendas já registradas no aparelho ficam guardadas e são enviadas depois da regularização.",
  "O pagamento confirmado regulariza a assinatura e libera o acesso automaticamente. A confirmação vem do banco/Asaas, nunca apenas do retorno da página de pagamento.",
  "Cancelamento antecipado: no plano anual fechado o pedido é registrado e analisado conforme as condições contratuais acordadas com a SYSGC; no plano com recorrência contínua ele não é possível antes dos 12 meses. Nenhuma multa, saldo devedor ou penalidade é calculada automaticamente por este sistema.",
];
