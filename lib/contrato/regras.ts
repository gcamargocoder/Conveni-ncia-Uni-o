import { diferencaDias, ehDataIso, gerarCronograma, somarMeses } from "@/lib/licenca/cronograma";
import { reaisContrato, dataContrato } from "./formatar";
import type { CodigoPlanoContrato } from "./tipos";

/**
 * REGRAS COMERCIAIS DO CONTRATO, como funções PURAS (sem banco, sem relógio, sem rede): o resultado depende só do que entra,
 * então pode ser conferido, repetido e auditado. NENHUMA delas cria cobrança, estorno ou chamada ao Asaas: só calculam e
 * explicam. Valores sempre em centavos (inteiros); datas sempre AAAA-MM-DD no dia civil de America/Sao_Paulo.
 */

export const PERCENTUAL_MULTA_RESCISAO = 20;
export const MESES_COMPROMISSO_INICIAL = 12;
export const DIAS_AVISO_REAJUSTE = 30;
export const DIAS_AVISO_DESCONTINUACAO = 60;
/** Direito de arrependimento (CDC, art. 49): 7 dias corridos a contar da contratação, quando aplicável. */
export const DIAS_ARREPENDIMENTO = 7;

/**
 * Está dentro do prazo do direito de arrependimento? (dia da contratação + 7 dias corridos, inclusive). O arrependimento NÃO é
 * rescisão antecipada: não gera multa. Esta função só mede o prazo; a restituição devida por lei é tratada manualmente.
 */
export function dentroDoArrependimento(dataContratacao: string, hoje: string): boolean {
  exigirData("dataContratacao", dataContratacao);
  exigirData("hoje", hoje);
  const d = diferencaDias(dataContratacao, hoje);
  return d >= 0 && d <= DIAS_ARREPENDIMENTO;
}

/**
 * MARCO INICIAL do prazo de arrependimento — PENDENTE DE VALIDAÇÃO JURÍDICA.
 * Hoje o sistema conta a partir da DATA DA CONTRATAÇÃO (início do contrato). Para serviço contratado a distância o marco
 * legal pode ser outro (ex.: disponibilização/recebimento do serviço) e depende da modalidade; não há base suficiente para
 * decidir, então o comportamento atual é preservado e o ponto único de troca é `marcoDoArrependimento`. Nenhuma incerteza
 * jurídica gera multa: o arrependimento nunca tem multa, e esta regra nunca cobra nada.
 */
export const MARCO_ARREPENDIMENTO = {
  referencia: "DATA_DA_CONTRATACAO",
  validacaoJuridica: "PENDENTE_DE_VALIDACAO_JURIDICA",
} as const;

export interface DatasDoArrependimento {
  /** Início do contrato (marco atualmente usado). */
  contratacao: string;
  /** Aceite eletrônico do contrato. */
  aceiteEm: string | null;
  /** Criação da assinatura no sistema (proxy da disponibilização do serviço; não é afirmação jurídica). */
  assinaturaCriadaEm: string | null;
  /** Primeiro pagamento confirmado. */
  primeiroPagamentoEm: string | null;
  /** Data do pedido de arrependimento. */
  solicitacao: string;
}

/** Marco (data) usado para contar o prazo. Para corrigir a regra no futuro, basta alterar esta função. */
export function marcoDoArrependimento(datas: Pick<DatasDoArrependimento, "contratacao">): string {
  return datas.contratacao;
}

function exigirData(nome: string, v: string): void {
  if (!ehDataIso(v)) throw new Error(`${nome} inválida: ${v}`);
}
function exigirCentavos(nome: string, v: number): void {
  if (!Number.isInteger(v) || v <= 0) throw new Error(`${nome} precisa ser um número inteiro de centavos maior que zero.`);
}

// =========================================================================== preço fixo e reajuste

/** Plano A tem preço FECHADO nos 12 meses: nunca é reajustado durante o contrato. */
export const planoTemPrecoFixo = (codigo: CodigoPlanoContrato): boolean => codigo === "ANUAL";

export interface ResultadoReajuste {
  permitido: boolean;
  motivo: string;
  valorAtualCentavos: number;
  novoValorCentavos: number;
  /** Primeiro dia em que um reajuste do Plano B pode valer (início + 12 meses). null no Plano A. */
  podeValerEm: string | null;
}

/**
 * Reajuste do Plano B: SÓ depois dos 12 meses iniciais, por IPCA/IBGE POSITIVO (em pontos-base: 450 = 4,50%), com aviso
 * prévio de pelo menos 30 dias. Índice nulo ou negativo não reduz nem altera o preço. O Plano A nunca é reajustado.
 */
export function calcularReajuste(p: {
  plano: CodigoPlanoContrato;
  valorAtualCentavos: number;
  inicio: string;
  /** Dia em que o novo valor passaria a valer. */
  aplicarEm: string;
  /** Dia em que o cliente foi avisado. */
  avisadoEm: string;
  ipcaPontosBase: number;
}): ResultadoReajuste {
  exigirData("inicio", p.inicio);
  exigirData("aplicarEm", p.aplicarEm);
  exigirData("avisadoEm", p.avisadoEm);
  exigirCentavos("valorAtualCentavos", p.valorAtualCentavos);
  if (!Number.isInteger(p.ipcaPontosBase)) throw new Error("ipcaPontosBase precisa ser inteiro.");
  const base = { valorAtualCentavos: p.valorAtualCentavos, novoValorCentavos: p.valorAtualCentavos };

  if (planoTemPrecoFixo(p.plano)) return { ...base, permitido: false, motivo: "Plano A: preço fechado durante os 12 meses contratados; não há reajuste.", podeValerEm: null };

  const podeValerEm = somarMeses(p.inicio, MESES_COMPROMISSO_INICIAL);
  if (p.aplicarEm < podeValerEm) return { ...base, permitido: false, motivo: `Plano B: o reajuste só pode valer depois dos 12 meses iniciais (a partir de ${dataContrato(podeValerEm)}).`, podeValerEm };
  if (diferencaDias(p.avisadoEm, p.aplicarEm) < DIAS_AVISO_REAJUSTE) return { ...base, permitido: false, motivo: `É preciso avisar o cliente com pelo menos ${DIAS_AVISO_REAJUSTE} dias de antecedência.`, podeValerEm };
  if (p.ipcaPontosBase <= 0) return { ...base, permitido: false, motivo: "IPCA/IBGE nulo ou negativo: não há reajuste.", podeValerEm };

  // arredonda ao centavo (meio para cima) com inteiros: sem erro de ponto flutuante
  const novo = Math.floor((p.valorAtualCentavos * (10000 + p.ipcaPontosBase) + 5000) / 10000);
  return { permitido: true, motivo: "Reajuste anual pelo IPCA/IBGE positivo, depois do período mínimo inicial e com aviso prévio de 30 dias.", valorAtualCentavos: p.valorAtualCentavos, novoValorCentavos: novo, podeValerEm };
}

// =========================================================================== rescisão antecipada (multa de 20%)

export interface ParcelaRestante {
  numero: number;
  vencimento: string;
  valorCentavos: number;
}

export interface DemonstrativoMulta {
  percentual: number;
  dataEfetiva: string;
  valorMensalCentavos: number;
  parcelasRestantes: ParcelaRestante[];
  saldoCentavos: number;
  multaCentavos: number;
  /** SEMPRE false: o sistema calcula e informa, não cobra. */
  cobrancaAutomatica: false;
  /** Passo a passo legível, para o cliente e para a auditoria conferirem. */
  memoria: string[];
}

/**
 * Multa por rescisão antecipada por iniciativa do cliente: 20% do SALDO das mensalidades restantes do período mínimo inicial
 * (12 meses). "Restantes" = mensalidades do período mínimo cujo vencimento é DEPOIS da data efetiva da rescisão. Cumprido o
 * período mínimo não restam parcelas e a multa é zero. Vale para os dois planos (o período mínimo é de 12 meses em ambos).
 * Só calcula: não cria cobrança.
 */
export function calcularMultaRescisao(p: { valorMensalCentavos: number; inicio: string; dataEfetiva: string }): DemonstrativoMulta {
  exigirData("inicio", p.inicio);
  exigirData("dataEfetiva", p.dataEfetiva);
  exigirCentavos("valorMensalCentavos", p.valorMensalCentavos);
  if (p.dataEfetiva < p.inicio) throw new Error("A data efetiva da rescisão não pode ser anterior ao início do contrato.");

  const restantes = gerarCronograma(p.inicio, MESES_COMPROMISSO_INICIAL)
    .filter((x) => x.vencimento > p.dataEfetiva)
    .map((x) => ({ numero: x.numero, vencimento: x.vencimento, valorCentavos: p.valorMensalCentavos }));
  const saldo = restantes.reduce((s, x) => s + x.valorCentavos, 0);
  const multa = Math.floor((saldo * PERCENTUAL_MULTA_RESCISAO + 50) / 100); // meio centavo para cima, com inteiros

  const memoria = [
    `Início do contrato: ${dataContrato(p.inicio)}. Período mínimo inicial: ${MESES_COMPROMISSO_INICIAL} mensalidades de ${reaisContrato(p.valorMensalCentavos)}.`,
    `Data efetiva da rescisão: ${dataContrato(p.dataEfetiva)}.`,
    restantes.length === 0
      ? "Nenhuma mensalidade do período mínimo vence depois dessa data: o compromisso inicial foi cumprido e não há multa."
      : `Mensalidades do período mínimo que vencem depois dessa data: ${restantes.map((x) => `nº ${x.numero} (${dataContrato(x.vencimento)})`).join(", ")}.`,
    `Saldo: ${restantes.length} × ${reaisContrato(p.valorMensalCentavos)} = ${reaisContrato(saldo)}.`,
    `Multa: ${PERCENTUAL_MULTA_RESCISAO}% de ${reaisContrato(saldo)} = ${reaisContrato(multa)}.`,
    "Este valor é apenas calculado e informado ao cliente; nenhuma cobrança é criada automaticamente.",
  ];
  return { percentual: PERCENTUAL_MULTA_RESCISAO, dataEfetiva: p.dataEfetiva, valorMensalCentavos: p.valorMensalCentavos, parcelasRestantes: restantes, saldoCentavos: saldo, multaCentavos: multa, cobrancaAutomatica: false, memoria };
}

// =========================================================================== descontinuação pela SYSGC (Cláusula 14)

export interface ParcelaContrato {
  numero: number;
  /** Vencimento = primeiro dia do período mensal que a parcela cobre (a mensalidade é paga no início do período). */
  vencimento: string;
  valorCentavos: number;
  paga: boolean;
}

export interface ResultadoDescontinuacao {
  dataEncerramento: string;
  /** Pagas, de período que começa DEPOIS do encerramento: devolvidas integralmente. */
  restituir: ParcelaContrato[];
  totalRestituirCentavos: number;
  /** Ainda não pagas, de período que começa depois do encerramento: o cliente fica DISPENSADO. */
  dispensadas: ParcelaContrato[];
  totalDispensadoCentavos: number;
  /** Pagas, de período já iniciado: usufruído, nada a devolver. */
  utilizadas: ParcelaContrato[];
  /**
   * Subconjunto de `utilizadas` cujo período ainda NÃO terminou na data do encerramento (o encerramento cai no meio dele). Pela
   * regra (restituição INTEGRAL do período pago e não disponibilizado, sem proporcional por dia) esse período conta como
   * utilizado e não gera restituição; fica sinalizado para a administração conferir, sem inventar fração.
   */
  emCurso: ParcelaContrato[];
  /** Não pagas e de período já iniciado até o encerramento: continuam devidas (não são "parcelas futuras"). */
  vencidasNaoPagas: ParcelaContrato[];
  /** SEMPRE 0: não há multa nem indenização na descontinuação. */
  multaCentavos: 0;
  indenizacaoCentavos: 0;
  memoria: string[];
}

/**
 * Descontinuação definitiva pelo SYSGC: o cliente fica dispensado das parcelas futuras, sem multa e sem indenização dos meses
 * restantes; recebe de volta, INTEGRALMENTE, o que pagou por períodos posteriores à data efetiva de encerramento; nada se devolve
 * por período já utilizado. Critério adotado: uma parcela cobre o período que COMEÇA no seu vencimento; se esse dia é depois da
 * data de encerramento o período não pode ser usado (devolve a mensalidade INTEGRAL); se é no dia do encerramento ou antes, o
 * período já foi usado (não devolve nada). NÃO existe cálculo proporcional por dia: o resultado é sempre a soma de mensalidades
 * inteiras. Parcelas ainda não pagas de períodos futuros são dispensadas (sem indenização). Só calcula: não restitui nada.
 */
export function calcularDescontinuacao(p: { parcelas: ParcelaContrato[]; dataEncerramento: string }): ResultadoDescontinuacao {
  exigirData("dataEncerramento", p.dataEncerramento);
  for (const x of p.parcelas) {
    exigirData(`vencimento da parcela ${x.numero}`, x.vencimento);
    exigirCentavos(`valor da parcela ${x.numero}`, x.valorCentavos);
  }
  const depois = (x: ParcelaContrato) => x.vencimento > p.dataEncerramento;
  const restituir = p.parcelas.filter((x) => x.paga && depois(x));
  const dispensadas = p.parcelas.filter((x) => !x.paga && depois(x));
  const utilizadas = p.parcelas.filter((x) => x.paga && !depois(x));
  // fim do período de uma parcela = início do período seguinte (próxima parcela ou +1 mês); só para SINALIZAR o "em curso"
  const ordenadas = [...p.parcelas].sort((a, b) => a.numero - b.numero);
  const fimDoPeriodo = (x: ParcelaContrato) => ordenadas.find((y) => y.numero === x.numero + 1)?.vencimento ?? somarMeses(x.vencimento, 1);
  const emCurso = utilizadas.filter((x) => fimDoPeriodo(x) > p.dataEncerramento);
  const vencidasNaoPagas = p.parcelas.filter((x) => !x.paga && !depois(x));
  const soma = (l: ParcelaContrato[]) => l.reduce((s, x) => s + x.valorCentavos, 0);
  const totalRestituir = soma(restituir);
  const totalDispensado = soma(dispensadas);

  const memoria = [
    `Data efetiva de encerramento: ${dataContrato(p.dataEncerramento)}.`,
    `Parcelas futuras ainda não pagas (dispensadas): ${dispensadas.length}, no total de ${reaisContrato(totalDispensado)}. O cliente não paga essas parcelas e não há multa nem indenização por elas.`,
    `Parcelas pagas por períodos posteriores ao encerramento (devolvidas integralmente): ${restituir.length}, no total de ${reaisContrato(totalRestituir)}.`,
    `Parcelas pagas por períodos já utilizados (sem devolução): ${utilizadas.length}.`,
    emCurso.length > 0
      ? `Atenção: ${emCurso.length} parcela(s) paga(s) cobre(m) um período que estava em curso no encerramento (nº ${emCurso.map((x) => x.numero).join(", ")}): não há restituição proporcional por dia; a regra devolve só o período INTEGRALMENTE não disponibilizado.`
      : "Nenhum período pago estava em curso no encerramento.",
    vencidasNaoPagas.length > 0 ? `Atenção: ${vencidasNaoPagas.length} parcela(s) de período já utilizado continua(m) em aberto e não se confundem com parcelas futuras.` : "Não há parcela de período já utilizado em aberto.",
    "Este resultado é apenas calculado: a restituição, quando devida, é feita pela SYSGC pelo mesmo meio de pagamento, quando tecnicamente possível.",
  ];
  return { dataEncerramento: p.dataEncerramento, restituir, totalRestituirCentavos: totalRestituir, dispensadas, totalDispensadoCentavos: totalDispensado, utilizadas, emCurso, vencidasNaoPagas, multaCentavos: 0, indenizacaoCentavos: 0, memoria };
}
