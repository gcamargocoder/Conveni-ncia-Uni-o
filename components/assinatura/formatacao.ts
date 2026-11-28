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
  "Plano anual: contrato mínimo de 12 meses, pago em 12 mensalidades. A 12ª mensalidade encerra a recorrência; a renovação nunca é automática e depende do seu aceite. Avisamos 30 dias antes do término e durante o último mês.",
  "Plano mensal: cobrança todo mês, por prazo indeterminado, até você cancelar. O cancelamento interrompe as próximas cobranças e o acesso segue até o fim do período já pago.",
  "Pagamento em atraso: no vencimento o sistema continua liberado, com aviso de pagamento pendente. Com 5 dias de atraso você recebe o segundo aviso, informando quantos dias restam. Com 10 dias de atraso sem confirmação do pagamento, o acesso operacional é suspenso.",
  "Durante a suspensão você continua podendo entrar, consultar e pagar as cobranças, falar com o suporte e sair. Nenhum dado seu é apagado ou alterado, e as vendas já registradas no aparelho ficam guardadas e são enviadas depois da regularização.",
  "O pagamento confirmado regulariza a assinatura e libera o acesso automaticamente. A confirmação vem do banco/Asaas, nunca apenas do retorno da página de pagamento.",
  "Cancelamento antecipado de contrato anual: o pedido é registrado e analisado conforme as condições contratuais acordadas com a SYSGC. Nenhuma multa ou cobrança de saldo é calculada automaticamente por este sistema.",
];
