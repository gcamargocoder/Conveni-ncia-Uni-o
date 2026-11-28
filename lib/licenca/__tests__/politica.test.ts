import { describe, it, expect } from "vitest";
import { avaliarLicenca, type CobrancaPolitica, type ContratoPolitica, type EntradaPolitica } from "../politica";
import { diferencaDias, ehDataIso, fimDoContratoAnual, gerarCronograma, somarDiasIso, somarMeses } from "../cronograma";
import { notificacoesDevidas } from "../notificacoes";

const ANUAL: ContratoPolitica = { tipo: "ANUAL", status: "ATIVO", inicio: "2026-01-10", fim: "2027-01-10", parcelas_previstas: 12 };
const MENSAL: ContratoPolitica = { tipo: "MENSAL", status: "ATIVO", inicio: "2026-01-10", fim: null, parcelas_previstas: null };

function cobrancas(venc: string[], pagas = 0, tipo: "PENDENTE" | "RECUSADA" = "PENDENTE"): CobrancaPolitica[] {
  return venc.map((v, i) => ({ id: `c${i + 1}`, numero_parcela: i + 1, vencimento: v, status: i < pagas ? "CONFIRMADA" : tipo }));
}
function entrada(hoje: string, extra: Partial<EntradaPolitica> = {}): EntradaPolitica {
  return { hoje, contrato: ANUAL, cobrancas: cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 1), ...extra };
}

describe("cronograma", () => {
  it("12 parcelas mensais ancoradas no dia da primeira; o fim do anual é início + 12 meses", () => {
    const c = gerarCronograma("2026-01-10", 12);
    expect(c).toHaveLength(12);
    expect(c[0]).toEqual({ numero: 1, vencimento: "2026-01-10" });
    expect(c[11]).toEqual({ numero: 12, vencimento: "2026-12-10" });
    expect(fimDoContratoAnual("2026-01-10")).toBe("2027-01-10");
  });
  it("dia 31 não 'arrasta': fevereiro vai a 28/29 e março volta ao 31", () => {
    const c = gerarCronograma("2026-01-31", 4).map((p) => p.vencimento);
    expect(c).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    expect(somarMeses("2024-01-31", 1)).toBe("2024-02-29"); // bissexto
    expect(somarMeses("2026-11-15", 3)).toBe("2027-02-15"); // virada de ano
  });
  it("diferença de dias é por calendário e valida datas", () => {
    expect(diferencaDias("2026-03-01", "2026-03-11")).toBe(10);
    expect(diferencaDias("2026-12-28", "2027-01-02")).toBe(5);
    expect(somarDiasIso("2026-02-27", 3)).toBe("2026-03-02");
    expect(ehDataIso("2026-02-30")).toBe(false);
    expect(ehDataIso("2026-02-28")).toBe(true);
  });
});

describe("tolerância: vencimento, 5º dia e 10º dia (dias corridos, calendário de São Paulo)", () => {
  // parcela 2 vence 2026-02-10 e está em aberto (a 1ª está paga)
  const base = (hoje: string, extra: Partial<EntradaPolitica> = {}) => avaliarLicenca(entrada(hoje, extra));

  it("antes do vencimento: ativa ou próxima do vencimento, sem aviso", () => {
    expect(base("2026-01-20")).toMatchObject({ estado: "ATIVA", acesso: "LIBERADO", avisoNivel: 0 });
    expect(base("2026-02-05")).toMatchObject({ estado: "PROXIMA_DO_VENCIMENTO", acesso: "LIBERADO", avisoNivel: 0 });
  });
  it("NO vencimento: continua liberado e mostra aviso de pagamento pendente", () => {
    const r = base("2026-02-10");
    expect(r).toMatchObject({ estado: "PAGAMENTO_PENDENTE", acesso: "LIBERADO", avisoNivel: 1, diasAtraso: 0, diasRestantesParaSuspensao: 10 });
    expect(r.mensagem).toMatch(/vence hoje/);
  });
  it("dias 1 a 4 de atraso: ainda pagamento pendente (primeiro aviso), liberado", () => {
    for (const hoje of ["2026-02-11", "2026-02-12", "2026-02-13", "2026-02-14"]) {
      expect(base(hoje), hoje).toMatchObject({ estado: "PAGAMENTO_PENDENTE", acesso: "LIBERADO", avisoNivel: 1 });
    }
  });
  it("5º dia: segundo aviso informando que restam 5 dias, ainda liberado", () => {
    const r = base("2026-02-15");
    expect(r).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", avisoNivel: 2, diasAtraso: 5, diasRestantesParaSuspensao: 5 });
    expect(r.mensagem).toMatch(/Restam 5 dia/);
  });
  it("dias 6 a 9: tolerância com a contagem regressiva, NUNCA bloqueia antes do prazo", () => {
    expect(base("2026-02-19")).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", diasRestantesParaSuspensao: 1 });
  });
  it("10º dia sem confirmação válida: suspende (só login/assinatura/suporte/sair)", () => {
    const r = base("2026-02-20");
    expect(r).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", avisoNivel: 3, diasAtraso: 10, suspensaoEm: "2026-02-20" });
    expect(base("2026-03-30")).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });
  });
  it("pagamento confirmado ANTES do bloqueio regulariza (parcela 2 paga em dia 7 → ativa)", () => {
    const pago = cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 2);
    expect(avaliarLicenca(entrada("2026-02-17", { cobrancas: pago }))).toMatchObject({ estado: "ATIVA", acesso: "LIBERADO", avisoNivel: 0 });
  });
  it("pagamento confirmado DEPOIS do bloqueio libera automaticamente", () => {
    expect(base("2026-02-25").acesso).toBe("SOMENTE_ASSINATURA");
    const pago = cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 2);
    expect(avaliarLicenca(entrada("2026-02-25", { cobrancas: pago }))).toMatchObject({ estado: "ATIVA", acesso: "LIBERADO" });
  });
  it("parcela estornada ou recusada volta a dever; cancelada não conta", () => {
    const cs = cobrancas(gerarCronograma("2026-01-10", 3).map((p) => p.vencimento), 2);
    cs[1].status = "ESTORNADA";
    expect(avaliarLicenca(entrada("2026-02-21", { cobrancas: cs })).estado).toBe("SUSPENSA");
    cs[1].status = "CANCELADA";
    expect(avaliarLicenca(entrada("2026-02-21", { cobrancas: cs })).estado).not.toBe("SUSPENSA");
  });
  it("a tolerância é configurável por plano (ex.: 3 e 7 dias)", () => {
    const cfg = { diasAvisoAtraso: 3, diasSuspensao: 7 };
    expect(base("2026-02-13", { config: cfg })).toMatchObject({ estado: "EM_TOLERANCIA", diasRestantesParaSuspensao: 4 });
    expect(base("2026-02-17", { config: cfg })).toMatchObject({ estado: "SUSPENSA" });
  });
  it("primeira cobrança ainda não paga e em dia: aguardando pagamento (liberado)", () => {
    const r = avaliarLicenca({ hoje: "2026-01-08", contrato: { ...ANUAL, status: "AGUARDANDO_PAGAMENTO" }, cobrancas: cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 0) });
    expect(r).toMatchObject({ estado: "AGUARDANDO_PAGAMENTO", acesso: "LIBERADO", parcelasPagas: 0 });
  });
  it("primeira cobrança vencida e não paga segue a mesma tolerância (10 dias → suspensa)", () => {
    const cs = cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 0);
    expect(avaliarLicenca({ hoje: "2026-01-20", contrato: { ...ANUAL, status: "AGUARDANDO_PAGAMENTO" }, cobrancas: cs }).estado).toBe("SUSPENSA");
  });
});

describe("falha de comunicação com o Asaas NÃO é inadimplência", () => {
  it("no 10º dia, sem verificação recente com o Asaas, a suspensão é ADIADA (acesso liberado)", () => {
    const r = avaliarLicenca(entrada("2026-02-20", { conciliacaoRecente: false }));
    expect(r).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", suspensaoAdiadaPorVerificacao: true });
  });
  it("com verificação recente que confirmou o atraso, suspende; sem vínculo (null), segue a regra normal", () => {
    expect(avaliarLicenca(entrada("2026-02-20", { conciliacaoRecente: true })).estado).toBe("SUSPENSA");
    expect(avaliarLicenca(entrada("2026-02-20", { conciliacaoRecente: null })).estado).toBe("SUSPENSA");
  });
  it("a falha só adia a SUSPENSÃO: antes do 10º dia nada muda", () => {
    expect(avaliarLicenca(entrada("2026-02-12", { conciliacaoRecente: false })).estado).toBe("PAGAMENTO_PENDENTE");
  });
});

describe("contrato anual: 12ª mensalidade, término e renovação", () => {
  const pagas12 = cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 12);
  it("12 pagas: sem pendentes e sem cobrança em aberto (a recorrência acabou)", () => {
    const r = avaliarLicenca({ hoje: "2026-12-20", contrato: ANUAL, cobrancas: pagas12 });
    expect(r).toMatchObject({ parcelasPagas: 12, parcelasPendentes: 0, parcelasPrevistas: 12, proximoVencimento: null, estado: "ATIVA" });
  });
  it("fora da janela de 30 dias não avisa; dentro avisa", () => {
    expect(avaliarLicenca({ hoje: "2026-12-05", contrato: ANUAL, cobrancas: pagas12 }).avisoRenovacao).toBe(false); // 36 dias
    expect(avaliarLicenca({ hoje: "2026-12-11", contrato: ANUAL, cobrancas: pagas12 })).toMatchObject({ avisoRenovacao: true, diasParaFimContrato: 30 });
    expect(avaliarLicenca({ hoje: "2027-01-05", contrato: ANUAL, cobrancas: pagas12 })).toMatchObject({ avisoRenovacao: true, diasParaFimContrato: 5 });
  });
  it("já renovado: não pede renovação de novo", () => {
    expect(avaliarLicenca({ hoje: "2026-12-20", contrato: { ...ANUAL, renovado: true }, cobrancas: pagas12 }).avisoRenovacao).toBe(false);
  });
  it("após o fim sem renovação: ENCERRADA, com carência de 10 dias e depois acesso restrito", () => {
    expect(avaliarLicenca({ hoje: "2027-01-10", contrato: ANUAL, cobrancas: pagas12 })).toMatchObject({ estado: "ENCERRADA", acesso: "LIBERADO" });
    expect(avaliarLicenca({ hoje: "2027-01-19", contrato: ANUAL, cobrancas: pagas12 }).acesso).toBe("LIBERADO");
    expect(avaliarLicenca({ hoje: "2027-01-20", contrato: ANUAL, cobrancas: pagas12 })).toMatchObject({ estado: "ENCERRADA", acesso: "SOMENTE_ASSINATURA" });
  });
  it("com renovação aceita o contrato não vira ENCERRADA", () => {
    expect(avaliarLicenca({ hoje: "2027-01-12", contrato: { ...ANUAL, renovado: true }, cobrancas: pagas12 }).estado).not.toBe("ENCERRADA");
  });
});

describe("plano mensal: recorrência contínua, sem fim", () => {
  it("nunca encerra no 12º mês e não pede renovação", () => {
    const cs = cobrancas(gerarCronograma("2026-01-10", 14).map((p) => p.vencimento), 13);
    const r = avaliarLicenca({ hoje: "2027-02-01", contrato: MENSAL, cobrancas: cs });
    expect(r).toMatchObject({ estado: expect.stringMatching(/ATIVA|PROXIMA/), parcelasPrevistas: null, parcelasPendentes: null, avisoRenovacao: false, diasParaFimContrato: null });
  });
  it("aplica a mesma política de tolerância (configurável)", () => {
    const cs = cobrancas(["2026-01-10", "2026-02-10"], 1);
    expect(avaliarLicenca({ hoje: "2026-02-20", contrato: MENSAL, cobrancas: cs }).estado).toBe("SUSPENSA");
  });
});

describe("cancelamento e ação manual da administração", () => {
  it("cancelamento efetivo no futuro: acesso normal até a data; depois CANCELADA restrita", () => {
    const base = { contrato: MENSAL, cobrancas: cobrancas(["2026-01-10"], 1), cancelamentoEfetivoEm: "2026-02-10" };
    expect(avaliarLicenca({ ...base, hoje: "2026-02-10" })).toMatchObject({ acesso: "LIBERADO", cancelamentoAgendado: true });
    expect(avaliarLicenca({ ...base, hoje: "2026-02-11" })).toMatchObject({ estado: "CANCELADA", acesso: "SOMENTE_ASSINATURA" });
  });
  it("suspensão manual bloqueia mesmo em dia; liberação manual vale só até a data limite", () => {
    expect(avaliarLicenca(entrada("2026-01-20", { override: { estado: "SUSPENSA" } }))).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", suspensoManualmente: true });
    const susp = entrada("2026-03-01", { override: { estado: "LIBERADA", ate: "2026-03-05" } });
    expect(avaliarLicenca(susp)).toMatchObject({ estado: "SUSPENSA", acesso: "LIBERADO", liberadoManualmente: true });
    expect(avaliarLicenca({ ...susp, hoje: "2026-03-06" })).toMatchObject({ acesso: "SOMENTE_ASSINATURA", liberadoManualmente: false });
  });
});

describe("notificações devidas (dedupe por chave determinística)", () => {
  const ctx = { contratoId: "k1", contratoTipo: "ANUAL" as const };
  it("cada estágio de atraso gera UMA notificação com chave própria", () => {
    const pend = notificacoesDevidas(avaliarLicenca(entrada("2026-02-10")), ctx);
    expect(pend.map((n) => n.tipo)).toEqual(["PAGAMENTO_PENDENTE"]);
    const tol = notificacoesDevidas(avaliarLicenca(entrada("2026-02-15")), ctx);
    expect(tol.map((n) => n.tipo)).toEqual(["SEGUNDO_AVISO"]);
    expect(tol[0].mensagem).toMatch(/Restam 5 dia/);
    const susp = notificacoesDevidas(avaliarLicenca(entrada("2026-02-20")), ctx);
    expect(susp.map((n) => n.tipo)).toEqual(["SUSPENSAO"]);
    expect(new Set([pend[0].chave, tol[0].chave, susp[0].chave]).size).toBe(3);
    expect(notificacoesDevidas(avaliarLicenca(entrada("2026-02-10")), ctx)[0].chave).toBe(pend[0].chave); // estável
  });
  it("renovação: 30, 15 e 7 dias, sem repetir fora da janela", () => {
    const pagas12 = cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 12);
    const tipos = (hoje: string) => notificacoesDevidas(avaliarLicenca({ hoje, contrato: ANUAL, cobrancas: pagas12 }), ctx).map((n) => n.tipo);
    expect(tipos("2026-12-05")).toEqual([]);
    expect(tipos("2026-12-11")).toEqual(["RENOVACAO_30_DIAS"]);
    expect(tipos("2026-12-26")).toEqual(["RENOVACAO_30_DIAS", "RENOVACAO_15_DIAS"]);
    expect(tipos("2027-01-04")).toEqual(["RENOVACAO_30_DIAS", "RENOVACAO_15_DIAS", "RENOVACAO_ULTIMA_SEMANA"]);
  });
});
