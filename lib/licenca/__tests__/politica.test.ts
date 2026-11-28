import { describe, it, expect } from "vitest";
import { avaliarLicenca, type CobrancaPolitica, type ContratoPolitica, type EntradaPolitica } from "../politica";
import { diferencaDias, ehDataIso, fimDoContratoAnual, gerarCronograma, somarDiasIso, somarMeses } from "../cronograma";
import { notificacoesDevidas } from "../notificacoes";
import { hojeLocal } from "@/lib/utils/fuso";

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

describe("tolerância de 7 dias corridos após o vencimento (calendário de São Paulo)", () => {
  // Parcela única em aberto com o vencimento informado (a regra olha só a primeira que ainda deve).
  const emAberto = (venc: string, hoje: string, extra: Partial<EntradaPolitica> = {}, status: CobrancaPolitica["status"] = "PENDENTE") =>
    avaliarLicenca({ hoje, contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: venc, status }], ...extra });

  it("antes do vencimento: sem aviso de atraso", () => {
    expect(emAberto("2026-02-10", "2026-01-20")).toMatchObject({ acesso: "LIBERADO", avisoNivel: 0, diasAtraso: null });
  });
  it("exemplo obrigatório: vence dia 15 → dia 15 normal, 16 a 22 tolerância, suspensão no dia 23", () => {
    const venc = "2026-04-15";
    const dia15 = emAberto(venc, "2026-04-15");
    expect(dia15).toMatchObject({ estado: "PAGAMENTO_PENDENTE", acesso: "LIBERADO", diasAtraso: 0, fimTolerancia: "2026-04-22", suspensaoEm: "2026-04-23", suspensaoPadraoEm: "2026-04-23" });
    expect(dia15.mensagem).toMatch(/vence hoje/);
    for (const d of ["16", "17", "18", "19", "20", "21", "22"]) {
      expect(emAberto(venc, `2026-04-${d}`), d).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", avisoNivel: 2, suspensaoEm: "2026-04-23" });
    }
    expect(emAberto(venc, "2026-04-16").diasRestantesParaSuspensao).toBe(7);
    expect(emAberto(venc, "2026-04-22").diasRestantesParaSuspensao).toBe(1);
    expect(emAberto(venc, "2026-04-22").mensagem).toMatch(/suspenso em 23\/04\/2026/);
    expect(emAberto(venc, "2026-04-23")).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", avisoNivel: 3, diasAtraso: 8 });
    expect(emAberto(venc, "2026-06-30")).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA" });
  });
  it("o dia do vencimento nunca bloqueia, nem a tolerância antes do 8º dia", () => {
    for (const hoje of ["2026-04-15", "2026-04-18", "2026-04-22"]) expect(emAberto("2026-04-15", hoje).acesso).toBe("LIBERADO");
  });
  it("fim de semana e feriado contam como dia corrido (vence sexta 2026-05-01, feriado: suspende só no sábado 09/05)", () => {
    // 01/05/2026 é sexta-feira (Dia do Trabalho); tolerância 02..08 (inclui sábado, domingo); suspensão 09/05 (sábado).
    expect(emAberto("2026-05-01", "2026-05-08").acesso).toBe("LIBERADO");
    expect(emAberto("2026-05-01", "2026-05-09")).toMatchObject({ acesso: "SOMENTE_ASSINATURA", suspensaoEm: "2026-05-09" });
  });
  it("virada de mês: vence 28/02 (ano comum) → tolerância até 07/03, suspensão 08/03", () => {
    expect(emAberto("2027-02-28", "2027-03-07", { contrato: MENSAL })).toMatchObject({ acesso: "LIBERADO", fimTolerancia: "2027-03-07" });
    expect(emAberto("2027-02-28", "2027-03-08", { contrato: MENSAL })).toMatchObject({ acesso: "SOMENTE_ASSINATURA", suspensaoEm: "2027-03-08" });
  });
  it("virada de mês em ano bissexto: vence 29/02/2028 → suspensão 08/03/2028", () => {
    expect(emAberto("2028-02-29", "2028-03-07", { contrato: MENSAL }).acesso).toBe("LIBERADO");
    expect(emAberto("2028-02-29", "2028-03-08", { contrato: MENSAL }).acesso).toBe("SOMENTE_ASSINATURA");
  });
  it("virada de ano: vence 28/12 → tolerância até 04/01, suspensão 05/01", () => {
    expect(emAberto("2026-12-28", "2027-01-04")).toMatchObject({ acesso: "LIBERADO", fimTolerancia: "2027-01-04", suspensaoEm: "2027-01-05" });
    expect(emAberto("2026-12-28", "2027-01-05").acesso).toBe("SOMENTE_ASSINATURA");
  });
  it("a data de 'hoje' é o dia civil de São Paulo, não o de UTC (o 22º às 22h em SP ainda é tolerância)", () => {
    // 2026-04-22 22:30 em São Paulo = 2026-04-23 01:30 UTC: ainda é dia 22 → liberado. 00:00 de SP já é dia 23 → suspenso.
    expect(emAberto("2026-04-15", hojeLocal(new Date("2026-04-23T01:30:00Z"))).acesso).toBe("LIBERADO");
    expect(emAberto("2026-04-15", hojeLocal(new Date("2026-04-23T03:00:00Z"))).acesso).toBe("SOMENTE_ASSINATURA");
  });
  it("pagamento confirmado no 7º dia regulariza; confirmado depois da suspensão libera automaticamente", () => {
    const paga = (hoje: string) => avaliarLicenca({ hoje, contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: "2026-04-15", status: "CONFIRMADA" }] });
    expect(paga("2026-04-22")).toMatchObject({ acesso: "LIBERADO", avisoNivel: 0 });
    expect(emAberto("2026-04-15", "2026-05-10").acesso).toBe("SOMENTE_ASSINATURA");
    expect(paga("2026-05-10")).toMatchObject({ estado: "ATIVA", acesso: "LIBERADO", avisoNivel: 0 });
  });
  it("parcela estornada ou recusada volta a dever; cancelada não conta", () => {
    expect(emAberto("2026-04-15", "2026-04-23", {}, "ESTORNADA").estado).toBe("SUSPENSA");
    expect(emAberto("2026-04-15", "2026-04-23", {}, "RECUSADA").estado).toBe("SUSPENSA");
    expect(emAberto("2026-04-15", "2026-04-23", {}, "CANCELADA").estado).not.toBe("SUSPENSA");
  });
  it("cartão recusado é falha de pagamento (RECUSADA): mesma tolerância de 7 dias, contrato continua o mesmo", () => {
    expect(emAberto("2026-04-15", "2026-04-20", {}, "RECUSADA")).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO" });
    expect(emAberto("2026-04-15", "2026-04-23", {}, "RECUSADA")).toMatchObject({ estado: "SUSPENSA" });
  });
  it("primeira cobrança ainda não paga e em dia: aguardando pagamento (liberado)", () => {
    const r = avaliarLicenca({ hoje: "2026-01-08", contrato: { ...ANUAL, status: "AGUARDANDO_PAGAMENTO" }, cobrancas: cobrancas(gerarCronograma("2026-01-10", 12).map((p) => p.vencimento), 0) });
    expect(r).toMatchObject({ estado: "AGUARDANDO_PAGAMENTO", acesso: "LIBERADO", parcelasPagas: 0 });
  });
  it("vale para os dois planos (anual fechado e recorrência contínua)", () => {
    const mensal = (hoje: string) => avaliarLicenca({ hoje, contrato: MENSAL, cobrancas: [{ id: "c1", numero_parcela: 3, vencimento: "2026-04-15", status: "PENDENTE" }] });
    expect(mensal("2026-04-22").acesso).toBe("LIBERADO");
    expect(mensal("2026-04-23")).toMatchObject({ estado: "SUSPENSA", suspensaoEm: "2026-04-23" });
  });
});

describe("prazo adicional de cortesia da administração", () => {
  const venc = "2026-04-15"; // tolerância até 22/04; suspensão padrão 23/04
  const com = (hoje: string, limite: string[], extra: Partial<EntradaPolitica> = {}) =>
    avaliarLicenca({ hoje, contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: venc, status: "PENDENTE" }], cortesias: limite.map((l) => ({ cobranca_id: "c1", limite: l })), ...extra });

  it("concedida ANTES do fim da tolerância: a suspensão efetiva é o dia seguinte ao fim da cortesia", () => {
    const r = com("2026-04-20", ["2026-04-27"]);
    expect(r).toMatchObject({ acesso: "LIBERADO", fimTolerancia: "2026-04-22", cortesiaAte: "2026-04-27", suspensaoPadraoEm: "2026-04-23", suspensaoEm: "2026-04-28", cortesiaVigente: false });
    expect(com("2026-04-23", ["2026-04-27"])).toMatchObject({ acesso: "LIBERADO", estado: "EM_TOLERANCIA", cortesiaVigente: true });
    expect(com("2026-04-23", ["2026-04-27"]).mensagem).toMatch(/cortesia/);
    expect(com("2026-04-27", ["2026-04-27"]).acesso).toBe("LIBERADO");
  });
  it("cortesia EXPIRADA sem pagamento: volta a suspender no dia seguinte", () => {
    expect(com("2026-04-28", ["2026-04-27"])).toMatchObject({ estado: "SUSPENSA", acesso: "SOMENTE_ASSINATURA", suspensaoEm: "2026-04-28" });
  });
  it("concedida DEPOIS da suspensão: restabelece o acesso pelos dias concedidos e não marca nada como paga", () => {
    expect(com("2026-05-02", []).acesso).toBe("SOMENTE_ASSINATURA");
    const r = com("2026-05-02", ["2026-05-05"]);
    expect(r).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", cortesiaVigente: true, parcelasPagas: 0, cobrancaEmAbertoId: "c1" });
    expect(com("2026-05-06", ["2026-05-05"]).acesso).toBe("SOMENTE_ASSINATURA");
  });
  it("concessões sucessivas: vale a maior data-limite; cortesia anterior à tolerância não encurta nada", () => {
    expect(com("2026-04-30", ["2026-04-27", "2026-05-04"])).toMatchObject({ acesso: "LIBERADO", cortesiaAte: "2026-05-04", suspensaoEm: "2026-05-05" });
    expect(com("2026-04-20", ["2026-04-18"])).toMatchObject({ cortesiaAte: null, suspensaoEm: "2026-04-23" });
  });
  it("a cortesia não vale para outra cobrança (não 'vaza' entre parcelas)", () => {
    const r = avaliarLicenca({ hoje: "2026-04-25", contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: venc, status: "PENDENTE" }], cortesias: [{ cobranca_id: "outra", limite: "2026-05-30" }] });
    expect(r.acesso).toBe("SOMENTE_ASSINATURA");
  });
  it("pagamento confirmado durante a cortesia regulariza normalmente", () => {
    const r = avaliarLicenca({ hoje: "2026-04-25", contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: venc, status: "CONFIRMADA" }], cortesias: [{ cobranca_id: "c1", limite: "2026-04-27" }] });
    expect(r).toMatchObject({ estado: "ATIVA", acesso: "LIBERADO", avisoNivel: 0, cortesiaVigente: false });
  });
  it("suspensão MANUAL da administração prevalece sobre a cortesia", () => {
    expect(com("2026-04-25", ["2026-04-27"], { override: { estado: "SUSPENSA" } })).toMatchObject({ acesso: "SOMENTE_ASSINATURA", suspensoManualmente: true });
  });
});

describe("falha de comunicação com o Asaas NÃO é inadimplência", () => {
  const venc = "2026-04-15";
  const r = (hoje: string, conciliacaoRecente: boolean | null) =>
    avaliarLicenca({ hoje, contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: venc, status: "PENDENTE" }], conciliacaoRecente });
  it("no 8º dia, sem verificação recente com o Asaas, a suspensão é ADIADA (acesso liberado)", () => {
    expect(r("2026-04-23", false)).toMatchObject({ estado: "EM_TOLERANCIA", acesso: "LIBERADO", suspensaoAdiadaPorVerificacao: true });
  });
  it("com verificação recente que confirmou o atraso, suspende; sem vínculo (null), segue a regra normal", () => {
    expect(r("2026-04-23", true).estado).toBe("SUSPENSA");
    expect(r("2026-04-23", null).estado).toBe("SUSPENSA");
  });
  it("a falha só adia a SUSPENSÃO: antes dela nada muda", () => {
    expect(r("2026-04-22", false).estado).toBe("EM_TOLERANCIA");
    expect(r("2026-04-15", false).estado).toBe("PAGAMENTO_PENDENTE");
  });
  it("a falha de comunicação nunca vira pagamento: a parcela continua devida", () => {
    expect(r("2026-04-23", false)).toMatchObject({ parcelasPagas: 0, cobrancaEmAbertoId: "c1" });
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
  const cob = (venc: string, status = "PENDENTE") => ({ numero_parcela: 2, vencimento: venc, valor_centavos: 15000, status });
  const c2 = { ...ctx, organizacao: "Loja Teste", cobranca: cob("2026-04-15") };
  const av = (hoje: string, extra: Partial<EntradaPolitica> = {}) => avaliarLicenca({ hoje, contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: "2026-04-15", status: "PENDENTE" }], ...extra });
  it("cada estágio de atraso gera notificações com chave própria e estável", () => {
    const pend = notificacoesDevidas(av("2026-04-15"), c2);
    expect(pend.map((n) => n.tipo)).toEqual(["PAGAMENTO_PENDENTE"]);
    const tol = notificacoesDevidas(av("2026-04-18"), c2);
    expect(tol.map((n) => n.tipo)).toEqual(["SEGUNDO_AVISO", "INADIMPLENCIA_PLATAFORMA"]);
    expect(tol[0].mensagem).toMatch(/Restam 5 dia/);
    const susp = notificacoesDevidas(av("2026-04-23"), c2);
    expect(susp.map((n) => n.tipo).sort()).toEqual(["INADIMPLENCIA_PLATAFORMA", "SUSPENSAO", "SUSPENSAO_PLATAFORMA"]);
    expect(new Set([pend[0].chave, tol[0].chave, susp.find((n) => n.tipo === "SUSPENSAO")!.chave]).size).toBe(3);
    expect(notificacoesDevidas(av("2026-04-15"), c2)[0].chave).toBe(pend[0].chave); // estável
    // o mesmo atraso em dias diferentes produz a MESMA chave de inadimplência (dedupe por cobrança)
    expect(notificacoesDevidas(av("2026-04-18"), c2)[1].chave).toBe(notificacoesDevidas(av("2026-04-20"), c2)[1].chave);
  });
  it("falha de cartão: o cliente recebe a orientação com vencimento, valor, tolerância e a data exata da suspensão", () => {
    const r = avaliarLicenca({ hoje: "2026-04-15", contrato: ANUAL, cobrancas: [{ id: "c1", numero_parcela: 2, vencimento: "2026-04-15", status: "RECUSADA" }] });
    const n = notificacoesDevidas(r, { ...c2, cobranca: cob("2026-04-15", "RECUSADA") });
    const falha = n.find((x) => x.tipo === "FALHA_PAGAMENTO")!;
    expect(falha.destino ?? "CLIENTE").toBe("CLIENTE");
    expect(falha.mensagem).toMatch(/15\/04\/2026/);
    expect(falha.mensagem).toMatch(/R\$ 150,00/);
    expect(falha.mensagem).toMatch(/7 dias corridos/);
    expect(falha.mensagem).toMatch(/23\/04\/2026/);
    expect(falha.mensagem).toMatch(/Atualize o cartão/);
    expect(falha.mensagem).toMatch(/contrato continua vigente/);
  });
  it("administrador da plataforma: empresa, parcela, vencimento, motivo, dias de tolerância e cortesia", () => {
    const r = av("2026-04-18", { cortesias: [{ cobranca_id: "c1", limite: "2026-04-27" }] });
    const adm = notificacoesDevidas(r, { ...c2, cobranca: cob("2026-04-15", "RECUSADA") }).find((x) => x.tipo === "INADIMPLENCIA_PLATAFORMA")!;
    expect(adm.destino).toBe("PLATAFORMA");
    expect(adm.titulo).toMatch(/Loja Teste/);
    expect(adm.mensagem).toMatch(/parcela 2/);
    expect(adm.mensagem).toMatch(/15\/04\/2026/);
    expect(adm.mensagem).toMatch(/recusada/);
    expect(adm.mensagem).toMatch(/3 de 7 dia/);
    expect(adm.mensagem).toMatch(/cortesia vigente até 27\/04\/2026/);
  });
  it("sem atraso e sem recusa: nenhuma notificação de inadimplência para a plataforma", () => {
    expect(notificacoesDevidas(av("2026-04-15"), c2).some((n) => n.destino === "PLATAFORMA")).toBe(false);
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
