import { describe, it, expect } from "vitest";
import { avaliarLicenca, type EntradaPolitica } from "../politica";
import { notificacoesDevidas } from "../notificacoes";
import { chaveAvisoDiario, DIAS_REGULARIZACAO, mensagemAvisoDiario, mensagemSuspensao, prazoDaRegularizacao, situacaoDaRegularizacao } from "../regularizacao";
import { somarDiasIso } from "../cronograma";
import { hojeLocal } from "@/lib/utils/fuso";

const base = (hoje: string, extra: Partial<EntradaPolitica> = {}): EntradaPolitica => ({
  hoje,
  contrato: { tipo: "MENSAL", status: "ATIVO", inicio: "2026-03-04", fim: null, parcelas_previstas: null, renovado: false },
  cobrancas: [
    { id: "c1", numero_parcela: 1, vencimento: "2026-03-04", status: "CONFIRMADA" },
    { id: "c2", numero_parcela: 2, vencimento: "2026-04-04", status: "PENDENTE" },
  ],
  ...extra,
});
const interrupcao = { id: "i1", inicio: "2026-03-20", ultimoDia: "2026-03-27" };

describe("prazo de regularização: 7 dias corridos, datas civis", () => {
  it("20/03 → liberado até 27/03 (inclusive) → suspensão em 28/03", () => {
    expect(DIAS_REGULARIZACAO).toBe(7);
    expect(prazoDaRegularizacao("2026-03-20")).toEqual({ inicio: "2026-03-20", ultimoDia: "2026-03-27", suspensaoEm: "2026-03-28" });
  });
  it("atravessa fim de mês, de ano e ano bissexto", () => {
    expect(prazoDaRegularizacao("2026-12-28")).toEqual({ inicio: "2026-12-28", ultimoDia: "2027-01-04", suspensaoEm: "2027-01-05" });
    expect(prazoDaRegularizacao("2028-02-26")).toEqual({ inicio: "2028-02-26", ultimoDia: "2028-03-04", suspensaoEm: "2028-03-05" }); // 2028 é bissexto
    expect(prazoDaRegularizacao("2027-02-26")).toEqual({ inicio: "2027-02-26", ultimoDia: "2027-03-05", suspensaoEm: "2027-03-06" });
  });
  it("situação por dia: dias 0 a 7 no prazo (restam 8 a 1), dia 8 vencido", () => {
    for (let d = 0; d <= 7; d++) expect(situacaoDaRegularizacao("2026-03-20", somarDiasIso("2026-03-20", d))).toEqual({ fase: "NO_PRAZO", dia: d, diasRestantes: 8 - d });
    expect(situacaoDaRegularizacao("2026-03-20", "2026-03-28")).toEqual({ fase: "VENCIDO", diasAposPrazo: 1 });
    expect(situacaoDaRegularizacao("2026-03-20", "2026-04-10")).toEqual({ fase: "VENCIDO", diasAposPrazo: 14 });
  });
  it("a data civil vem de America/Sao_Paulo: 27/03 às 22:30 em SP ainda é 27/03 (já é 28/03 em UTC)", () => {
    const tarde = new Date("2026-03-28T01:30:00Z"); // 27/03 22:30 em São Paulo
    expect(hojeLocal(tarde)).toBe("2026-03-27");
    expect(situacaoDaRegularizacao("2026-03-20", hojeLocal(tarde)).fase).toBe("NO_PRAZO");
    const meiaNoite = new Date("2026-03-28T03:30:00Z"); // 28/03 00:30 em São Paulo
    expect(hojeLocal(meiaNoite)).toBe("2026-03-28");
    expect(situacaoDaRegularizacao("2026-03-20", hojeLocal(meiaNoite)).fase).toBe("VENCIDO");
  });
});

describe("política: a interrupção só ENDURECE e nunca quita", () => {
  it("sem interrupção nada muda (resultado idêntico, campo interrupcao nulo)", () => {
    const r = avaliarLicenca(base("2026-03-20"));
    expect(r.interrupcao).toBeNull();
    expect(r.estado).toBe("ATIVA");
    expect(r.acesso).toBe("LIBERADO");
  });
  it("dias 0 a 7: EM_TOLERANCIA com acesso LIBERADO, datas e dias restantes", () => {
    for (let d = 0; d <= 7; d++) {
      const hoje = somarDiasIso("2026-03-20", d);
      const r = avaliarLicenca(base(hoje, { interrupcao }));
      expect(r.estado, hoje).toBe("EM_TOLERANCIA");
      expect(r.acesso, hoje).toBe("LIBERADO");
      expect(r.suspensaoEm).toBe("2026-03-28");
      expect(r.fimTolerancia).toBe("2026-03-27");
      expect(r.diasRestantesParaSuspensao).toBe(8 - d);
      expect(r.diasAtraso).toBeNull(); // não é atraso de parcela
      expect(r.interrupcao).toMatchObject({ dia: d, vencida: false, diasRestantes: 8 - d });
    }
  });
  it("a partir do dia 8: SUSPENSA (só Assinatura/cobranças/suporte)", () => {
    for (const hoje of ["2026-03-28", "2026-03-29", "2026-05-01"]) {
      const r = avaliarLicenca(base(hoje, { interrupcao }));
      expect(r.estado).toBe("SUSPENSA");
      expect(r.acesso).toBe("SOMENTE_ASSINATURA");
      expect(r.interrupcao).toMatchObject({ vencida: true, diasRestantes: 0 });
    }
  });
  it("verificação no Asaas indisponível adia a suspensão (falha de comunicação ≠ dívida)", () => {
    const r = avaliarLicenca(base("2026-03-29", { interrupcao, conciliacaoRecente: false }));
    expect(r.estado).toBe("EM_TOLERANCIA");
    expect(r.acesso).toBe("LIBERADO");
    expect(r.suspensaoAdiadaPorVerificacao).toBe(true);
  });
  it("não atenua um estado pior nem a decisão da administração; não derruba a liberação manual", () => {
    expect(avaliarLicenca(base("2026-03-22", { interrupcao, override: { estado: "SUSPENSA" } })).estado).toBe("SUSPENSA");
    const liberada = avaliarLicenca(base("2026-03-29", { interrupcao, override: { estado: "LIBERADA", ate: "2026-04-30" } }));
    expect(liberada.acesso).toBe("LIBERADO");
    expect(liberada.liberadoManualmente).toBe(true);
    expect(avaliarLicenca(base("2026-03-22", { interrupcao, cancelamentoEfetivoEm: "2026-03-21" })).estado).toBe("CANCELADA");
  });
  it("com inadimplência anterior, vale a suspensão MAIS PRÓXIMA", () => {
    // parcela vence 04/04 e não é paga; interrupção em 02/04 (suspende 10/04); inadimplência suspende em 12/04
    const e = (hoje: string) => base(hoje, { interrupcao: { id: "i2", inicio: "2026-04-02", ultimoDia: "2026-04-09" } });
    expect(avaliarLicenca(e("2026-04-09")).estado).toBe("EM_TOLERANCIA");
    expect(avaliarLicenca(e("2026-04-10")).estado).toBe("SUSPENSA");
    // inadimplência mais antiga que suspende ANTES da interrupção prevalece
    const antiga = avaliarLicenca({ ...base("2026-04-12", { interrupcao: { id: "i3", inicio: "2026-04-11", ultimoDia: "2026-04-18" } }), cobrancas: [{ id: "c1", numero_parcela: 1, vencimento: "2026-04-01", status: "PENDENTE" }] });
    expect(antiga.estado).toBe("SUSPENSA");
  });
  it("contrato anual encerrado sem renovação mantém a regra própria (a interrupção não muda)", () => {
    const r = avaliarLicenca({ ...base("2027-03-10", { interrupcao }), contrato: { tipo: "ANUAL", status: "ENCERRADO", inicio: "2026-03-04", fim: "2027-03-04", parcelas_previstas: 12, renovado: false } });
    expect(r.estado).toBe("ENCERRADA");
  });
});

describe("notificações da regularização: uma por dia, chave por interrupção+dia, texto orientando como regularizar", () => {
  const ctx = { contratoId: "ct1", contratoTipo: "MENSAL" as const, organizacao: "Loja Teste" };
  const tipos = (hoje: string, extra: Partial<EntradaPolitica> = {}) => notificacoesDevidas(avaliarLicenca(base(hoje, { interrupcao, ...extra })), ctx);

  it("dia 0 a 7: exatamente UMA notificação diária ao cliente, com chave determinística do dia", () => {
    const chaves = new Set<string>();
    for (let d = 0; d <= 7; d++) {
      const hoje = somarDiasIso("2026-03-20", d);
      const n = tipos(hoje).filter((x) => x.tipo === "REGULARIZACAO_RECORRENCIA");
      expect(n).toHaveLength(1);
      expect(n[0].chave).toBe(chaveAvisoDiario("i1", hoje));
      expect(n[0].destino ?? "CLIENTE").toBe("CLIENTE");
      chaves.add(n[0].chave);
      // avaliar de novo no mesmo dia dá a MESMA chave (reprocessar nunca duplica)
      expect(tipos(hoje).filter((x) => x.tipo === "REGULARIZACAO_RECORRENCIA")[0].chave).toBe(n[0].chave);
    }
    expect(chaves.size).toBe(8);
  });
  it("o texto identifica a data final e a suspensão, e orienta a regularizar (fatura ou suporte), sem prometer troca de cartão", () => {
    const m = mensagemAvisoDiario("2026-03-20", "2026-03-22");
    expect(m.mensagem).toContain("27/03/2026");
    expect(m.mensagem).toContain("28/03/2026");
    expect(m.mensagem).toContain("Restam 6 dia(s)");
    expect(m.mensagem).toMatch(/link da fatura/);
    expect(m.mensagem).toMatch(/suporte/);
    expect(m.mensagem).toMatch(/nunca pede nem guarda o número do cartão/);
    expect(m.mensagem).toMatch(/nada foi cancelado nem quitado/);
    expect(mensagemAvisoDiario("2026-03-20", "2026-03-27").mensagem).toContain("suspenso amanhã");
    expect(mensagemAvisoDiario("2026-03-20", "2026-03-27").titulo).toMatch(/Último dia/);
  });
  it("aviso à plataforma uma única vez por interrupção; severidade crítica no último dia", () => {
    const plat = (hoje: string) => tipos(hoje).filter((x) => x.destino === "PLATAFORMA");
    expect(plat("2026-03-20").map((x) => x.chave)).toEqual(["plat:regul:i1"]);
    expect(plat("2026-03-24").map((x) => x.chave)).toEqual(["plat:regul:i1"]);
    expect(tipos("2026-03-27").find((x) => x.tipo === "REGULARIZACAO_RECORRENCIA")!.severidade).toBe("CRITICA");
  });
  it("depois do prazo: avisos de suspensão (cliente e plataforma), uma vez; sem aviso 'diário' e sem 'pagamento em atraso' enganoso", () => {
    const n = tipos("2026-03-29");
    expect(n.filter((x) => x.tipo === "SUSPENSAO_RECORRENCIA")).toHaveLength(1);
    expect(n.filter((x) => x.tipo === "SUSPENSAO_RECORRENCIA_PLATAFORMA")).toHaveLength(1);
    expect(n.some((x) => x.tipo === "REGULARIZACAO_RECORRENCIA")).toBe(false);
    expect(n.some((x) => x.tipo === "SEGUNDO_AVISO" || x.tipo === "SUSPENSAO")).toBe(false);
    expect(tipos("2026-03-29").map((x) => x.chave)).toEqual(tipos("2026-04-03").map((x) => x.chave)); // as chaves não dependem do dia (antes do vencimento da parcela 2)
    expect(mensagemSuspensao("2026-03-20").mensagem).toMatch(/preservados/);
  });
  it("sem interrupção não nasce nenhum aviso de regularização; durante o prazo não aparece 'pagamento em atraso'", () => {
    expect(notificacoesDevidas(avaliarLicenca(base("2026-03-22")), ctx).filter((x) => /RECORRENCIA/.test(x.tipo))).toHaveLength(0);
    expect(tipos("2026-03-22").some((x) => x.tipo === "SEGUNDO_AVISO")).toBe(false);
  });
});
