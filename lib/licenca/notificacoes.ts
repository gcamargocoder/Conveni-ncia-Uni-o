import { dataBR, DIAS_TOLERANCIA, type ResultadoPolitica } from "./politica";
import { somarDiasIso } from "./cronograma";
import { chaveAvisoDiario, chaveAvisoPlataforma, chaveSuspensao, chaveSuspensaoPlataforma, mensagemAvisoDiario, mensagemSuspensao } from "./regularizacao";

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
  | "CANCELAMENTO"
  | "FALHA_PAGAMENTO"
  | "CORTESIA"
  | "CONTRATACAO"
  | "INADIMPLENCIA_PLATAFORMA"
  | "CANCELAMENTO_PEDIDO_PLATAFORMA"
  | "SUSPENSAO_PLATAFORMA"
  | "REGULARIZACAO_RECORRENCIA"
  | "SUSPENSAO_RECORRENCIA"
  | "RECORRENCIA_REGULARIZADA"
  | "REGULARIZACAO_VINCULADA"
  | "INTERRUPCAO_PLATAFORMA"
  | "SUSPENSAO_RECORRENCIA_PLATAFORMA"
  | "LIMITE_ASAAS_PLATAFORMA";

/** Quem lê: o cliente da conveniência (tela Assinatura) ou a administração da plataforma (área do SaaS). */
export type DestinoNotificacao = "CLIENTE" | "PLATAFORMA";

export interface NotificacaoDevida {
  tipo: TipoNotificacao;
  chave: string;
  severidade: "INFO" | "AVISO" | "CRITICA";
  titulo: string;
  mensagem: string;
  destino?: DestinoNotificacao;
}

export interface CobrancaNotificacao {
  numero_parcela: number;
  vencimento: string;
  valor_centavos: number;
  /** Status interno da cobrança (RECUSADA = tentativa de cobrança automática não aprovada). */
  status: string;
}

/**
 * Tempo, após a criação do contrato, em que a cobrança INICIAL (parcela 1 do ciclo 1, vencida no dia da contratação) ainda é
 * considerada "em confirmação": o Checkout hospedado cria a cobrança e a confirma em seguida (no Sandbox, ~1 s depois; o evento de
 * criação chega antes do de confirmação). Dentro dessa janela o aviso "pagamento pendente" é adiado; passada a janela, a mesma
 * chave `venc:{cobrança}` nasce normalmente (nada é suprimido, só adiado).
 */
export const JANELA_CONFIRMACAO_INICIAL_MS = 15 * 60 * 1000;
/** Defasagem aceita entre o relógio da aplicação e o do banco (que carimba `created_at`): `agora` até 1 min ANTES da criação ainda conta como "recém-criado". */
export const DEFASAGEM_RELOGIO_MS = 60 * 1000;

/** A cobrança é a INICIAL da contratação e o pagamento dela ainda está dentro da janela de confirmação? */
export function pagamentoInicialEmConfirmacao(p: {
  numeroParcela: number;
  status: string;
  vencimento: string;
  contratoInicio: string;
  cicloNumero: number;
  contratoCriadoEm: Date;
  agora: Date;
}): boolean {
  if (p.numeroParcela !== 1 || p.cicloNumero !== 1 || p.status !== "PENDENTE" || p.vencimento !== p.contratoInicio) return false;
  const decorrido = p.agora.getTime() - p.contratoCriadoEm.getTime();
  return decorrido >= -DEFASAGEM_RELOGIO_MS && decorrido <= JANELA_CONFIRMACAO_INICIAL_MS;
}

export interface ContextoNotificacao {
  contratoId: string;
  contratoTipo: "ANUAL" | "MENSAL";
  /** A cobrança em aberto é a inicial da contratação e ainda está sendo confirmada: não avisar "pendente" ainda. */
  pagamentoInicialEmConfirmacao?: boolean;
  /** Cobrança em aberto (a que decide o atraso), quando existir. */
  cobranca?: CobrancaNotificacao | null;
  /** Nome da empresa/cliente, para a notificação da plataforma. */
  organizacao?: string;
}

const reais = (c: number) => `R$ ${(c / 100).toFixed(2).replace(".", ",")}`;

/** Texto padrão do aviso de data: o que muda e quando. */
function textoPrazos(r: ResultadoPolitica, venc: string): string {
  const fim = r.fimTolerancia ?? somarDiasIso(venc, DIAS_TOLERANCIA);
  const susp = r.suspensaoEm ?? somarDiasIso(venc, DIAS_TOLERANCIA + 1);
  return r.cortesiaAte
    ? `Há um prazo adicional de cortesia: o acesso fica liberado até ${dataBR(r.cortesiaAte)} e pode ser suspenso a partir de ${dataBR(susp)}.`
    : `O acesso permanece liberado durante a tolerância de ${DIAS_TOLERANCIA} dias corridos (até ${dataBR(fim)}) e pode ser suspenso a partir de ${dataBR(susp)} se o pagamento não for confirmado.`;
}

/** Notificações guiadas pelo ESTADO e pelo calendário (as guiadas por evento — pagamento, renovação — nascem no serviço). */
export function notificacoesDevidas(r: ResultadoPolitica, ctx: ContextoNotificacao): NotificacaoDevida[] {
  const out: NotificacaoDevida[] = [];
  const cob = r.cobrancaEmAbertoId;
  const c = ctx.cobranca ?? null;
  const parcela = c ? `parcela ${c.numero_parcela} (vencimento ${dataBR(c.vencimento)}, ${reais(c.valor_centavos)})` : "mensalidade";

  if (cob && r.estado === "PAGAMENTO_PENDENTE" && !ctx.pagamentoInicialEmConfirmacao) {
    out.push({
      tipo: "PAGAMENTO_PENDENTE",
      chave: `venc:${cob}`,
      severidade: "AVISO",
      titulo: "Pagamento pendente",
      mensagem: `Sua ${parcela} vence hoje e ainda não foi confirmada. O sistema continua liberado. ${c ? textoPrazos(r, c.vencimento) : ""} Pague pela tela Assinatura para evitar a suspensão.`.replace(/\s+/g, " ").trim(),
    });
  }
  if (cob && c && c.status === "RECUSADA") {
    // Cartão cancelado/perdido/recusado/expirado ou cobrança automática que falhou: é falha de PAGAMENTO, não cancelamento do contrato.
    out.push({
      tipo: "FALHA_PAGAMENTO",
      chave: `falha:${cob}`,
      severidade: "AVISO",
      titulo: "A cobrança automática não foi aprovada",
      mensagem: `A cobrança automática da ${parcela} não foi aprovada ou não foi confirmada. Seu contrato continua vigente e a parcela segue pendente. ${textoPrazos(r, c.vencimento)} Atualize o cartão ou regularize o pagamento pelo link da fatura na tela Assinatura.`,
    });
  }
  if (cob && r.estado === "EM_TOLERANCIA" && !r.suspensaoAdiadaPorVerificacao && r.diasAtraso !== null) {
    out.push({
      tipo: "SEGUNDO_AVISO",
      chave: `aviso2:${cob}`,
      severidade: "AVISO",
      titulo: "Segundo aviso: regularize o pagamento",
      mensagem: `Seu pagamento está em atraso. Restam ${r.diasRestantesParaSuspensao ?? 0} dia(s) até a suspensão do acesso${r.suspensaoEm ? ` (prevista para ${dataBR(r.suspensaoEm)})` : ""}. Regularize pela tela Assinatura; atualize o cartão se ele foi recusado ou cancelado.`,
    });
  }
  // Administração da plataforma: quem está inadimplente, qual parcela, motivo, dias de tolerância e eventual cortesia.
  if (cob && c && (c.status === "RECUSADA" || (r.diasAtraso !== null && r.diasAtraso >= 1 && r.estado !== "ENCERRADA"))) {
    const motivo =
      c.status === "RECUSADA"
        ? "cobrança automática recusada (o Asaas não informa o motivo detalhado no aviso)"
        : "pagamento não confirmado até o vencimento (nenhuma recusa registrada)";
    out.push({
      tipo: "INADIMPLENCIA_PLATAFORMA",
      chave: `plat:inad:${cob}`,
      severidade: "AVISO",
      destino: "PLATAFORMA",
      titulo: `Inadimplência: ${ctx.organizacao ?? "cliente"}`,
      mensagem: `${ctx.organizacao ?? "Cliente"} — ${parcela}. Motivo: ${motivo}. Tolerância: ${Math.min(r.diasAtraso ?? 0, DIAS_TOLERANCIA)} de ${DIAS_TOLERANCIA} dia(s) transcorridos. Suspensão prevista para ${dataBR(r.suspensaoPadraoEm ?? somarDiasIso(c.vencimento, DIAS_TOLERANCIA + 1))}${r.cortesiaAte ? `; cortesia vigente até ${dataBR(r.cortesiaAte)}` : "; sem prazo de cortesia"}. O contrato continua vigente.`,
    });
  }
  if (cob && c && r.estado === "SUSPENSA" && r.diasAtraso !== null) {
    out.push({
      tipo: "SUSPENSAO_PLATAFORMA",
      chave: `plat:susp:${cob}`,
      severidade: "CRITICA",
      destino: "PLATAFORMA",
      titulo: `Acesso suspenso: ${ctx.organizacao ?? "cliente"}`,
      mensagem: `${ctx.organizacao ?? "Cliente"} foi suspensa por falta de pagamento da ${parcela}, após ${DIAS_TOLERANCIA} dias de tolerância${r.cortesiaAte ? ` e cortesia até ${dataBR(r.cortesiaAte)}` : ""}. Dá para conceder prazo adicional de cortesia na área da plataforma.`,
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
  // Recorrência interrompida no Asaas: UM aviso por dia durante o prazo (chave por interrupção + dia civil: reprocessar webhook,
  // reavaliar ou rodar a rotina de novo nunca duplica), um aviso de suspensão e os avisos da plataforma. O contrato e as parcelas seguem devidos.
  const ir = r.interrupcao;
  if (ir && r.estado !== "CANCELADA" && r.estado !== "ENCERRADA") {
    const nome = ctx.organizacao ?? "cliente";
    out.push({
      tipo: "INTERRUPCAO_PLATAFORMA",
      chave: chaveAvisoPlataforma(ir.id),
      severidade: "AVISO",
      destino: "PLATAFORMA",
      titulo: `Recorrência interrompida: ${nome}`,
      mensagem: `${nome}: a assinatura foi encerrada/inativada no Asaas em ${dataBR(ir.inicio)} sem que o sistema a tenha cancelado. Prazo de regularização de ${DIAS_TOLERANCIA} dias corridos: acesso liberado até ${dataBR(ir.ultimoDia)}, suspensão em ${dataBR(ir.suspensaoEm)}. Contrato, parcelas e dívida preservados; nada foi quitado nem cancelado.`,
    });
    if (!ir.vencida && r.acesso === "LIBERADO") {
      const m = mensagemAvisoDiario(ir.inicio, ir.hoje);
      out.push({ tipo: "REGULARIZACAO_RECORRENCIA", chave: chaveAvisoDiario(ir.id, ir.hoje), severidade: ir.diasRestantes <= 1 ? "CRITICA" : "AVISO", titulo: m.titulo, mensagem: m.mensagem });
    } else if (ir.vencida && r.estado === "SUSPENSA") {
      const m = mensagemSuspensao(ir.inicio);
      out.push({ tipo: "SUSPENSAO_RECORRENCIA", chave: chaveSuspensao(ir.id), severidade: "CRITICA", titulo: m.titulo, mensagem: m.mensagem });
      out.push({
        tipo: "SUSPENSAO_RECORRENCIA_PLATAFORMA",
        chave: chaveSuspensaoPlataforma(ir.id),
        severidade: "CRITICA",
        destino: "PLATAFORMA",
        titulo: `Acesso suspenso (recorrência): ${nome}`,
        mensagem: `${nome} foi suspensa: a recorrência interrompida em ${dataBR(ir.inicio)} não foi regularizada até ${dataBR(ir.ultimoDia)}. Dá para conceder prazo adicional de cortesia na área da plataforma.`,
      });
    }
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
