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
 * Regra de tolerância (configurável por plano; padrão aprovado):
 *   atraso 0–4 dias  → PAGAMENTO_PENDENTE (uso liberado, aviso de pagamento pendente)
 *   atraso 5–9 dias  → EM_TOLERANCIA (uso liberado, segundo aviso: "restam N dias")
 *   atraso ≥ 10 dias → SUSPENSA (só login, Assinatura, cobranças, suporte e sair)
 */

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
  /** Dias de atraso para o segundo aviso. */
  diasAvisoAtraso: number;
  /** Dias de atraso para suspender. */
  diasSuspensao: number;
  /** Quantos dias antes do vencimento a assinatura fica "próxima do vencimento". */
  diasProximoVencimento: number;
  /** Aviso de renovação do contrato anual (dias antes do fim). */
  diasAvisoRenovacao: number;
}

export const CONFIG_PADRAO: ConfigPolitica = {
  diasAvisoAtraso: 5,
  diasSuspensao: 10,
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
  /**
   * null = não se aplica (Asaas não configurado ou assinatura sem vínculo);
   * true = conciliação bem-sucedida recente; false = há vínculo com o Asaas e a conciliação falhou/está vencida.
   */
  conciliacaoRecente?: boolean | null;
  config?: Partial<ConfigPolitica>;
}

export type NivelAviso = 0 | 1 | 2 | 3;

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
  /** Dia (inclusive) a partir do qual o acesso é suspenso, se houver atraso. */
  suspensaoEm: string | null;
  parcelasPagas: number;
  parcelasPrevistas: number | null;
  parcelasPendentes: number | null;
  diasParaFimContrato: number | null;
  avisoRenovacao: boolean;
  suspensaoAdiadaPorVerificacao: boolean;
  liberadoManualmente: boolean;
  suspensoManualmente: boolean;
  cancelamentoAgendado: boolean;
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
    mensagem,
  });

  // 1) Cancelamento já efetivado (fim do período pago).
  if (e.cancelamentoEfetivoEm && e.hoje > e.cancelamentoEfetivoEm) {
    return aplicarOverride(res("CANCELADA", "SOMENTE_ASSINATURA", 3, "Assinatura cancelada."), e);
  }

  // 2) Contrato anual terminado sem renovação: carência igual à de suspensão, depois acesso restrito.
  if (e.contrato.tipo === "ANUAL" && e.contrato.fim && e.hoje >= e.contrato.fim && !e.contrato.renovado) {
    const dias = diferencaDias(e.contrato.fim, e.hoje);
    const limite = somarDiasIso(e.contrato.fim, cfg.diasSuspensao);
    const bloqueado = dias >= cfg.diasSuspensao;
    return aplicarOverride(
      res(
        "ENCERRADA",
        bloqueado ? "SOMENTE_ASSINATURA" : "LIBERADO",
        bloqueado ? 3 : 1,
        bloqueado ? "Contrato encerrado. Renove para voltar a usar o sistema." : `Contrato encerrado. Renove até ${limite} para não perder o acesso.`,
        { diasAtraso: dias, diasRestantesParaSuspensao: Math.max(cfg.diasSuspensao - dias, 0), suspensaoEm: limite }
      ),
      e
    );
  }

  // 3) Atraso: primeira cobrança que ainda deve e já venceu.
  if (b.aberta && b.aberta.vencimento <= e.hoje) {
    const atraso = diferencaDias(b.aberta.vencimento, e.hoje);
    const suspensaoEm = somarDiasIso(b.aberta.vencimento, cfg.diasSuspensao);
    const restantes = Math.max(cfg.diasSuspensao - atraso, 0);
    if (atraso >= cfg.diasSuspensao) {
      if (e.conciliacaoRecente === false) {
        // Há vínculo com o Asaas, mas não conseguimos confirmar que ainda está em aberto: não presume inadimplência.
        return aplicarOverride(
          res("EM_TOLERANCIA", "LIBERADO", 2, "Estamos confirmando seu pagamento junto ao banco. O acesso segue liberado enquanto isso.", {
            diasAtraso: atraso,
            diasRestantesParaSuspensao: 0,
            suspensaoEm,
            suspensaoAdiadaPorVerificacao: true,
          }),
          e
        );
      }
      return aplicarOverride(
        res("SUSPENSA", "SOMENTE_ASSINATURA", 3, "Acesso suspenso por falta de pagamento. Regularize para voltar a usar o sistema.", {
          diasAtraso: atraso,
          diasRestantesParaSuspensao: 0,
          suspensaoEm,
        }),
        e
      );
    }
    if (atraso >= cfg.diasAvisoAtraso) {
      return aplicarOverride(
        res("EM_TOLERANCIA", "LIBERADO", 2, `Pagamento em atraso. Restam ${restantes} dia(s) para regularizar antes da suspensão do acesso.`, {
          diasAtraso: atraso,
          diasRestantesParaSuspensao: restantes,
          suspensaoEm,
        }),
        e
      );
    }
    return aplicarOverride(
      res("PAGAMENTO_PENDENTE", "LIBERADO", 1, atraso === 0 ? "Sua mensalidade vence hoje. Pague para manter o acesso." : "Pagamento pendente. Regularize para evitar a suspensão.", {
        diasAtraso: atraso,
        diasRestantesParaSuspensao: restantes,
        suspensaoEm,
      }),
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
