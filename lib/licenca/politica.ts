import { diferencaDias, somarDiasIso } from "./cronograma";

/**
 * Política de licenciamento — função PURA. O servidor passa o "hoje" já convertido para o dia civil de
 * America/Sao_Paulo (lib/utils/fuso.ts → hojeLocal); o relógio do navegador nunca entra aqui.
 *
 * O atraso é DERIVADO das datas de vencimento das cobranças registradas (não de um evento "overdue" do Asaas, que pode
 * se perder ou chegar fora de ordem). Falha de comunicação com o Asaas NUNCA vira inadimplência: o estado só muda por
 * dados registrados; e a suspensão por atraso só é aplicada depois de uma conciliação bem-sucedida quando o Asaas está
 * configurado (`conciliacaoRecente === false` adia a suspensão).
 *
 * Regra de inadimplência (comercial, 7 dias corridos — substitui a antiga 5/10 dias):
 *   no dia do vencimento (atraso 0)      → PAGAMENTO_PENDENTE (vence normalmente; uso liberado)
 *   dias 1 a 7 após o vencimento         → EM_TOLERANCIA (uso liberado, "restam N dias")
 *   a partir do 8º dia após o vencimento → SUSPENSA (só login, Assinatura, cobranças, suporte e sair)
 * Ex.: vence dia 15 → 16..22 tolerância → suspensão no dia 23.
 *
 * Prazo ADICIONAL de cortesia (concedido por um administrador da plataforma, sempre justificado e auditado fora daqui)
 * adia a data efetiva de suspensão; NÃO quita, NÃO muda vencimento nem valor. A política só recebe a data-limite
 * resultante (`cortesiaAte`, último dia liberado) — o histórico de cada concessão fica no banco.
 */

/** Dias corridos de tolerância depois do vencimento (regra comercial; não é configurável por plano). */
export const DIAS_TOLERANCIA = 7;

/** "YYYY-MM-DD" → "dd/mm/aaaa" para mensagens ao usuário. */
export const dataBR = (iso: string): string => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

export type EstadoLicenca =
  | "AGUARDANDO_PAGAMENTO"
  | "ATIVA"
  | "PROXIMA_DO_VENCIMENTO"
  | "PAGAMENTO_PENDENTE"
  | "EM_TOLERANCIA"
  | "SUSPENSA"
  | "CANCELADA"
  | "ENCERRADA";

export const ESTADOS_LICENCA: readonly EstadoLicenca[] = [
  "AGUARDANDO_PAGAMENTO",
  "ATIVA",
  "PROXIMA_DO_VENCIMENTO",
  "PAGAMENTO_PENDENTE",
  "EM_TOLERANCIA",
  "SUSPENSA",
  "CANCELADA",
  "ENCERRADA",
];

export type Acesso = "LIBERADO" | "SOMENTE_ASSINATURA";
export type StatusCobranca = "PENDENTE" | "CONFIRMADA" | "RECUSADA" | "ESTORNADA" | "CANCELADA";

export interface ConfigPolitica {
  /** Dias corridos de tolerância após o vencimento (padrão 7). */
  diasTolerancia: number;
  /**
   * Carência (dias) depois do FIM de um contrato anual sem renovação. Regra automática EXISTENTE, mantida como estava
   * (10 dias) e a validar comercialmente; não se confunde com a tolerância de parcela.
   */
  diasCarenciaPosContrato: number;
  /** Quantos dias antes do vencimento a assinatura fica "próxima do vencimento". */
  diasProximoVencimento: number;
  /** Aviso de renovação do contrato anual (dias antes do fim). */
  diasAvisoRenovacao: number;
}

export const CONFIG_PADRAO: ConfigPolitica = {
  diasTolerancia: DIAS_TOLERANCIA,
  diasCarenciaPosContrato: 10,
  diasProximoVencimento: 5,
  diasAvisoRenovacao: 30,
};

export interface CobrancaPolitica {
  id?: string;
  numero_parcela: number;
  vencimento: string; // YYYY-MM-DD
  status: StatusCobranca;
}

export interface ContratoPolitica {
  tipo: "ANUAL" | "MENSAL";
  status: "AGUARDANDO_PAGAMENTO" | "ATIVO" | "ENCERRADO" | "CANCELADO";
  inicio: string;
  fim: string | null;
  parcelas_previstas: number | null;
  /** Existe um contrato posterior (renovação aceita)? */
  renovado?: boolean;
}

export interface EntradaPolitica {
  hoje: string;
  contrato: ContratoPolitica;
  cobrancas: CobrancaPolitica[];
  cancelamentoEfetivoEm?: string | null;
  override?: { estado: "SUSPENSA" | "LIBERADA"; ate?: string | null } | null;
  /** Concessões de cortesia (uma por registro): vale a maior data-limite (último dia liberado) da cobrança em aberto. */
  cortesias?: { cobranca_id: string; limite: string }[];
  /**
   * null = não se aplica (Asaas não configurado ou assinatura sem vínculo);
   * true = conciliação bem-sucedida recente; false = há vínculo com o Asaas e a conciliação falhou/está vencida.
   */
  conciliacaoRecente?: boolean | null;
  /**
   * Recorrência interrompida no Asaas e ainda não regularizada (prazo de regularização de 7 dias corridos). `inicio` é o dia civil da
   * interrupção; `ultimoDia` = inicio + 7 (último dia liberado). Só endurece: nunca quita nem libera ninguém.
   */
  interrupcao?: { id: string; inicio: string; ultimoDia: string } | null;
  config?: Partial<ConfigPolitica>;
}

export type NivelAviso = 0 | 1 | 2 | 3;

/** Situação do prazo de regularização da recorrência interrompida (presente só enquanto a interrupção está ABERTA). */
export interface InterrupcaoAvaliada {
  id: string;
  inicio: string;
  ultimoDia: string;
  /** Primeiro dia de suspensão por esta interrupção (ultimoDia + 1). */
  suspensaoEm: string;
  /** Dia civil da avaliação (America/Sao_Paulo). */
  hoje: string;
  /** Dias corridos desde a interrupção (0 = o próprio dia). */
  dia: number;
  /** Dias até a suspensão (1 = suspende amanhã); 0 quando o prazo já venceu. */
  diasRestantes: number;
  vencida: boolean;
}

export interface ResultadoPolitica {
  estado: EstadoLicenca;
  acesso: Acesso;
  /** 0 nenhum · 1 pagamento pendente (no vencimento) · 2 segundo aviso (restam N dias) · 3 suspensão. */
  avisoNivel: NivelAviso;
  diasAtraso: number | null;
  diasRestantesParaSuspensao: number | null;
  /** Primeira cobrança não paga (a que decide o atraso). */
  cobrancaEmAbertoId: string | null;
  proximoVencimento: string | null;
  /** Dia (inclusive) a partir do qual o acesso é suspenso, já considerando a cortesia (data EFETIVA de suspensão). */
  suspensaoEm: string | null;
  /** Último dia dos 7 dias de tolerância padrão (vencimento + 7). */
  fimTolerancia: string | null;
  /** Data de suspensão SEM cortesia (vencimento + 8). */
  suspensaoPadraoEm: string | null;
  /** Último dia liberado por cortesia (se existir alguma que ultrapasse a tolerância padrão). */
  cortesiaAte: string | null;
  /** Hoje está dentro do prazo adicional de cortesia (depois dos 7 dias padrão)? */
  cortesiaVigente: boolean;
  parcelasPagas: number;
  parcelasPrevistas: number | null;
  parcelasPendentes: number | null;
  diasParaFimContrato: number | null;
  avisoRenovacao: boolean;
  suspensaoAdiadaPorVerificacao: boolean;
  liberadoManualmente: boolean;
  suspensoManualmente: boolean;
  cancelamentoAgendado: boolean;
  interrupcao: InterrupcaoAvaliada | null;
  mensagem: string;
}

/** Cobranças que ainda "devem": não pagas e não canceladas. Recusada e estornada voltam a dever. */
const DEVE = new Set<StatusCobranca>(["PENDENTE", "RECUSADA", "ESTORNADA"]);

function resultadoBase(e: EntradaPolitica, cfg: ConfigPolitica) {
  const ordenadas = [...e.cobrancas].filter((c) => c.status !== "CANCELADA").sort((a, b) => a.vencimento.localeCompare(b.vencimento) || a.numero_parcela - b.numero_parcela);
  const pagas = ordenadas.filter((c) => c.status === "CONFIRMADA").length;
  const aberta = ordenadas.find((c) => DEVE.has(c.status)) ?? null;
  const previstas = e.contrato.parcelas_previstas;
  const diasParaFim = e.contrato.fim ? diferencaDias(e.hoje, e.contrato.fim) : null;
  return {
    ordenadas,
    pagas,
    aberta,
    previstas,
    diasParaFim,
    avisoRenovacao:
      e.contrato.tipo === "ANUAL" && !e.contrato.renovado && diasParaFim !== null && diasParaFim > 0 && diasParaFim <= cfg.diasAvisoRenovacao,
  };
}

export function avaliarLicenca(e: EntradaPolitica): ResultadoPolitica {
  return aplicarInterrupcao(avaliarBase(e), e);
}

/**
 * Recorrência interrompida: soma um SEGUNDO motivo de suspensão (o prazo de 7 dias da interrupção) ao da inadimplência. Vale a data
 * mais próxima das duas. Nunca atenua um estado pior (suspensa, cancelada, encerrada, suspensa pela administração) e nunca remove
 * a liberação manual da administração. Com a verificação no Asaas indisponível, a suspensão é adiada (falha de comunicação ≠ dívida).
 */
function aplicarInterrupcao(r: ResultadoPolitica, e: EntradaPolitica): ResultadoPolitica {
  const i = e.interrupcao;
  if (!i) return r;
  const suspensaoI = somarDiasIso(i.ultimoDia, 1);
  const dia = Math.max(diferencaDias(i.inicio, e.hoje), 0);
  const vencida = e.hoje > i.ultimoDia;
  const info: InterrupcaoAvaliada = { id: i.id, inicio: i.inicio, ultimoDia: i.ultimoDia, suspensaoEm: suspensaoI, hoje: e.hoje, dia, diasRestantes: vencida ? 0 : diferencaDias(e.hoje, suspensaoI), vencida };
  const comInfo = { ...r, interrupcao: info };
  if (r.estado === "CANCELADA" || r.estado === "ENCERRADA" || r.suspensoManualmente || r.liberadoManualmente || r.acesso === "SOMENTE_ASSINATURA") return comInfo;
  // A decisão da administração (suspender ou liberar temporariamente) vale também para a suspensão que vem da interrupção.

  // Data efetiva de suspensão: a mais próxima entre a da interrupção e a da inadimplência (se houver).
  const suspensaoEm = r.suspensaoEm && r.suspensaoEm < suspensaoI ? r.suspensaoEm : suspensaoI;
  const porInterrupcao = suspensaoEm === suspensaoI;
  if (e.hoje >= suspensaoEm) {
    if (e.conciliacaoRecente === false) {
      return { ...comInfo, estado: "EM_TOLERANCIA", acesso: "LIBERADO", avisoNivel: 2, suspensaoEm, fimTolerancia: i.ultimoDia, diasRestantesParaSuspensao: 0, suspensaoAdiadaPorVerificacao: true, mensagem: "Estamos confirmando a situação da sua cobrança junto ao banco. O acesso segue liberado enquanto isso." };
    }
    return aplicarOverride(
      {
        ...comInfo,
        estado: "SUSPENSA",
        acesso: "SOMENTE_ASSINATURA",
        avisoNivel: 3,
        suspensaoEm,
        fimTolerancia: i.ultimoDia,
        diasRestantesParaSuspensao: 0,
        mensagem: porInterrupcao ? "Acesso suspenso: a cobrança recorrente foi interrompida e não foi regularizada no prazo. Regularize para voltar a usar o sistema." : r.mensagem,
      },
      e
    );
  }
  // Ainda no prazo: se a inadimplência já deu um aviso/estado com data mais próxima, ele prevalece; senão vale o prazo da interrupção.
  if (!porInterrupcao) return comInfo;
  const restantes = diferencaDias(e.hoje, suspensaoI);
  return {
    ...comInfo,
    estado: "EM_TOLERANCIA",
    avisoNivel: 2,
    suspensaoEm: suspensaoI,
    fimTolerancia: i.ultimoDia,
    diasRestantesParaSuspensao: restantes,
    mensagem: `A cobrança recorrente da assinatura foi interrompida. O acesso segue liberado até ${dataBR(i.ultimoDia)} e será suspenso em ${dataBR(suspensaoI)} se a situação não for regularizada.`,
  };
}

function avaliarBase(e: EntradaPolitica): ResultadoPolitica {
  const cfg: ConfigPolitica = { ...CONFIG_PADRAO, ...(e.config ?? {}) };
  const b = resultadoBase(e, cfg);

  const comum = {
    cobrancaEmAbertoId: b.aberta?.id ?? null,
    proximoVencimento: b.aberta?.vencimento ?? null,
    parcelasPagas: b.pagas,
    parcelasPrevistas: b.previstas,
    parcelasPendentes: b.previstas === null ? null : Math.max(b.previstas - b.pagas, 0),
    diasParaFimContrato: b.diasParaFim,
    avisoRenovacao: b.avisoRenovacao,
    cancelamentoAgendado: Boolean(e.cancelamentoEfetivoEm && e.hoje <= e.cancelamentoEfetivoEm),
  };

  const sem = {
    diasAtraso: null as number | null,
    diasRestantesParaSuspensao: null as number | null,
    suspensaoEm: null as string | null,
    fimTolerancia: null as string | null,
    suspensaoPadraoEm: null as string | null,
    cortesiaAte: null as string | null,
    cortesiaVigente: false,
    suspensaoAdiadaPorVerificacao: false,
  };
  const res = (estado: EstadoLicenca, acesso: Acesso, avisoNivel: NivelAviso, mensagem: string, extra: Partial<typeof sem> = {}): ResultadoPolitica => ({
    estado,
    acesso,
    avisoNivel,
    ...sem,
    ...extra,
    ...comum,
    liberadoManualmente: false,
    suspensoManualmente: false,
    interrupcao: null,
    mensagem,
  });

  // 1) Cancelamento já efetivado (fim do período pago).
  if (e.cancelamentoEfetivoEm && e.hoje > e.cancelamentoEfetivoEm) {
    return aplicarOverride(res("CANCELADA", "SOMENTE_ASSINATURA", 3, "Assinatura cancelada."), e);
  }

  // 2) Contrato anual terminado sem renovação: carência igual à de suspensão, depois acesso restrito.
  if (e.contrato.tipo === "ANUAL" && e.contrato.fim && e.hoje >= e.contrato.fim && !e.contrato.renovado) {
    const dias = diferencaDias(e.contrato.fim, e.hoje);
    const limite = somarDiasIso(e.contrato.fim, cfg.diasCarenciaPosContrato);
    const bloqueado = dias >= cfg.diasCarenciaPosContrato;
    return aplicarOverride(
      res(
        "ENCERRADA",
        bloqueado ? "SOMENTE_ASSINATURA" : "LIBERADO",
        bloqueado ? 3 : 1,
        bloqueado ? "Contrato encerrado. Renove para voltar a usar o sistema." : `Contrato encerrado. Renove até ${dataBR(limite)} para não perder o acesso.`,
        { diasAtraso: dias, diasRestantesParaSuspensao: Math.max(cfg.diasCarenciaPosContrato - dias, 0), suspensaoEm: limite }
      ),
      e
    );
  }

  // 3) Atraso: primeira cobrança que ainda deve e já venceu. Tolerância = DIAS_TOLERANCIA dias corridos DEPOIS do vencimento;
  //    o acesso só é suspenso no dia seguinte ao fim da tolerância (e da cortesia, se houver). Datas civis, sem UTC.
  if (b.aberta && b.aberta.vencimento <= e.hoje) {
    const atraso = diferencaDias(b.aberta.vencimento, e.hoje);
    const fimTolerancia = somarDiasIso(b.aberta.vencimento, cfg.diasTolerancia);
    const suspensaoPadraoEm = somarDiasIso(b.aberta.vencimento, cfg.diasTolerancia + 1);
    const maiorCortesia = (e.cortesias ?? []).filter((c) => c.cobranca_id === b.aberta!.id).reduce<string | null>((m, c) => (m === null || c.limite > m ? c.limite : m), null);
    const cortesiaAte = maiorCortesia && maiorCortesia > fimTolerancia ? maiorCortesia : null;
    const ultimoDiaLiberado = cortesiaAte ?? fimTolerancia;
    const suspensaoEm = somarDiasIso(ultimoDiaLiberado, 1);
    const cortesiaVigente = cortesiaAte !== null && e.hoje > fimTolerancia && e.hoje <= cortesiaAte;
    const datas = { fimTolerancia, suspensaoPadraoEm, cortesiaAte, cortesiaVigente, suspensaoEm };

    if (e.hoje > ultimoDiaLiberado) {
      if (e.conciliacaoRecente === false) {
        // Há vínculo com o Asaas, mas não conseguimos confirmar que ainda está em aberto: não presume inadimplência.
        return aplicarOverride(
          res("EM_TOLERANCIA", "LIBERADO", 2, "Estamos confirmando seu pagamento junto ao banco. O acesso segue liberado enquanto isso.", {
            ...datas,
            diasAtraso: atraso,
            diasRestantesParaSuspensao: 0,
            suspensaoAdiadaPorVerificacao: true,
          }),
          e
        );
      }
      return aplicarOverride(
        res("SUSPENSA", "SOMENTE_ASSINATURA", 3, "Acesso suspenso por falta de pagamento. Regularize para voltar a usar o sistema.", {
          ...datas,
          diasAtraso: atraso,
          diasRestantesParaSuspensao: 0,
        }),
        e
      );
    }
    const restantes = diferencaDias(e.hoje, suspensaoEm);
    if (atraso === 0) {
      return aplicarOverride(
        res("PAGAMENTO_PENDENTE", "LIBERADO", 1, "Sua mensalidade vence hoje. Pague para manter o acesso.", { ...datas, diasAtraso: atraso, diasRestantesParaSuspensao: restantes }),
        e
      );
    }
    return aplicarOverride(
      res(
        "EM_TOLERANCIA",
        "LIBERADO",
        2,
        cortesiaVigente
          ? `Pagamento em atraso. Prazo adicional de cortesia concedido: o acesso segue liberado até ${dataBR(ultimoDiaLiberado)} e será suspenso em ${dataBR(suspensaoEm)} se o pagamento não for confirmado.`
          : `Pagamento em atraso. O acesso segue liberado até ${dataBR(ultimoDiaLiberado)} e será suspenso em ${dataBR(suspensaoEm)} se o pagamento não for confirmado.`,
        { ...datas, diasAtraso: atraso, diasRestantesParaSuspensao: restantes }
      ),
      e
    );
  }

  // 4) Em dia: aguardando a primeira confirmação, próxima do vencimento, ou ativa.
  if (b.pagas === 0 && b.aberta) {
    return aplicarOverride(res("AGUARDANDO_PAGAMENTO", "LIBERADO", 0, "Aguardando a confirmação do primeiro pagamento."), e);
  }
  if (b.aberta && diferencaDias(e.hoje, b.aberta.vencimento) <= cfg.diasProximoVencimento) {
    const d = diferencaDias(e.hoje, b.aberta.vencimento);
    return aplicarOverride(res("PROXIMA_DO_VENCIMENTO", "LIBERADO", 0, `Próxima mensalidade vence em ${d} dia(s).`), e);
  }
  return aplicarOverride(res("ATIVA", "LIBERADO", 0, "Assinatura ativa."), e);
}

/** Ação manual do administrador da plataforma (sempre justificada e auditada fora daqui). */
function aplicarOverride(r: ResultadoPolitica, e: EntradaPolitica): ResultadoPolitica {
  const o = e.override;
  if (!o) return r;
  if (o.estado === "SUSPENSA") {
    return { ...r, estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", avisoNivel: 3, suspensoManualmente: true, mensagem: "Acesso suspenso pela administração. Fale com o suporte." };
  }
  if (o.estado === "LIBERADA" && o.ate && e.hoje <= o.ate && r.acesso === "SOMENTE_ASSINATURA") {
    return { ...r, acesso: "LIBERADO", liberadoManualmente: true, mensagem: `Acesso liberado temporariamente pela administração até ${o.ate}.` };
  }
  return r;
}

export const acessoLiberado = (r: Pick<ResultadoPolitica, "acesso">): boolean => r.acesso === "LIBERADO";
