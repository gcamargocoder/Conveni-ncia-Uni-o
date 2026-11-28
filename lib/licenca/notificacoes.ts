import type { ResultadoPolitica } from "./politica";

/**
 * Notificações DENTRO do sistema, derivadas do estado calculado. A `chave` é determinística (por cobrança/contrato):
 * a mesma notificação nunca é criada duas vezes (UNIQUE assinatura_id+chave). E-mail: este módulo NÃO envia e-mail e
 * nunca registra "enviado" — o canal externo fica como NAO_CONFIGURADO até existir um provedor configurado.
 */

export type TipoNotificacao =
  | "PAGAMENTO_PENDENTE"
  | "SEGUNDO_AVISO"
  | "SUSPENSAO"
  | "REATIVACAO"
  | "PAGAMENTO_CONFIRMADO"
  | "RENOVACAO_30_DIAS"
  | "RENOVACAO_15_DIAS"
  | "RENOVACAO_ULTIMA_SEMANA"
  | "RENOVACAO_CONFIRMADA"
  | "CONTRATO_ENCERRADO"
  | "CANCELAMENTO";

export interface NotificacaoDevida {
  tipo: TipoNotificacao;
  chave: string;
  severidade: "INFO" | "AVISO" | "CRITICA";
  titulo: string;
  mensagem: string;
}

export interface ContextoNotificacao {
  contratoId: string;
  contratoTipo: "ANUAL" | "MENSAL";
}

/** Notificações guiadas pelo ESTADO e pelo calendário (as guiadas por evento — pagamento, renovação — nascem no serviço). */
export function notificacoesDevidas(r: ResultadoPolitica, ctx: ContextoNotificacao): NotificacaoDevida[] {
  const out: NotificacaoDevida[] = [];
  const cob = r.cobrancaEmAbertoId;

  if (cob && r.estado === "PAGAMENTO_PENDENTE") {
    out.push({
      tipo: "PAGAMENTO_PENDENTE",
      chave: `venc:${cob}`,
      severidade: "AVISO",
      titulo: "Pagamento pendente",
      mensagem: "Sua mensalidade venceu e ainda não foi confirmada. O sistema continua liberado. Pague pela tela Assinatura para evitar a suspensão.",
    });
  }
  if (cob && r.estado === "EM_TOLERANCIA") {
    out.push({
      tipo: "SEGUNDO_AVISO",
      chave: `aviso2:${cob}`,
      severidade: "AVISO",
      titulo: "Segundo aviso: regularize o pagamento",
      mensagem: `Seu pagamento está em atraso. Restam ${r.diasRestantesParaSuspensao ?? 0} dia(s) para regularizar antes da suspensão do acesso${r.suspensaoEm ? ` (em ${r.suspensaoEm})` : ""}.`,
    });
  }
  if (cob && r.estado === "SUSPENSA" && r.diasAtraso !== null) {
    out.push({
      tipo: "SUSPENSAO",
      chave: `susp:${cob}`,
      severidade: "CRITICA",
      titulo: "Acesso suspenso por falta de pagamento",
      mensagem: "O acesso operacional foi suspenso. Seus dados estão preservados. Regularize pela tela Assinatura e o acesso volta automaticamente.",
    });
  }
  if (ctx.contratoTipo === "ANUAL" && r.avisoRenovacao && r.diasParaFimContrato !== null) {
    const d = r.diasParaFimContrato;
    const base = (tipo: TipoNotificacao, sufixo: string, titulo: string, severidade: NotificacaoDevida["severidade"]) =>
      out.push({
        tipo,
        chave: `${sufixo}:${ctx.contratoId}`,
        severidade,
        titulo,
        mensagem: `Seu contrato anual termina em ${d} dia(s). A renovação não é automática: renove pela tela Assinatura para continuar usando o sistema.`,
      });
    if (d <= 30) base("RENOVACAO_30_DIAS", "ren30", "Seu contrato termina em até 30 dias", "INFO");
    if (d <= 15) base("RENOVACAO_15_DIAS", "ren15", "Renovação do contrato: faltam 15 dias ou menos", "AVISO");
    if (d <= 7) base("RENOVACAO_ULTIMA_SEMANA", "ren7", "Último aviso: o contrato termina esta semana", "AVISO");
  }
  if (r.estado === "ENCERRADA") {
    out.push({
      tipo: "CONTRATO_ENCERRADO",
      chave: `enc:${ctx.contratoId}`,
      severidade: r.acesso === "LIBERADO" ? "AVISO" : "CRITICA",
      titulo: "Contrato anual encerrado",
      mensagem: r.mensagem,
    });
  }
  return out;
}
