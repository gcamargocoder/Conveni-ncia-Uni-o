import { describe, expect, it } from "vitest";
import {
  DIAS_AVISO_REAJUSTE,
  PERCENTUAL_MULTA_RESCISAO,
  calcularDescontinuacao,
  calcularMultaRescisao,
  calcularReajuste,
  planoTemPrecoFixo,
  type ParcelaContrato,
} from "../regras";
import { gerarCronograma } from "@/lib/licenca/cronograma";

const INICIO = "2026-03-04";
const V = 9900;

describe("Plano A: preço fixo durante os 12 meses (e Plano B reajustável só depois)", () => {
  it("o Plano A tem preço fixo; o Plano B não", () => {
    expect(planoTemPrecoFixo("ANUAL")).toBe(true);
    expect(planoTemPrecoFixo("MENSAL")).toBe(false);
  });

  it("o Plano A nunca é reajustado, em nenhuma data, com qualquer índice e aviso", () => {
    for (const aplicarEm of ["2026-04-01", "2026-12-31", "2027-03-04", "2030-01-01"]) {
      const r = calcularReajuste({ plano: "ANUAL", valorAtualCentavos: V, inicio: INICIO, aplicarEm, avisadoEm: "2025-01-01", ipcaPontosBase: 1000 });
      expect(r, aplicarEm).toMatchObject({ permitido: false, novoValorCentavos: V, valorAtualCentavos: V, podeValerEm: null });
      expect(r.motivo).toContain("Plano A");
    }
  });

  it("Plano B: NÃO reajusta antes de completar os 12 meses iniciais (nem um dia antes)", () => {
    const antes = calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 14900, inicio: INICIO, aplicarEm: "2027-03-03", avisadoEm: "2026-12-01", ipcaPontosBase: 450 });
    expect(antes).toMatchObject({ permitido: false, novoValorCentavos: 14900, podeValerEm: "2027-03-04" });
    expect(antes.motivo).toContain("12 meses iniciais");
    const cedo = calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 14900, inicio: INICIO, aplicarEm: "2026-06-01", avisadoEm: "2026-01-01", ipcaPontosBase: 450 });
    expect(cedo.permitido).toBe(false);
  });

  it("Plano B: depois dos 12 meses, com IPCA positivo e aviso de pelo menos 30 dias, reajusta (arredondando ao centavo)", () => {
    const r = calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 14900, inicio: INICIO, aplicarEm: "2027-03-04", avisadoEm: "2027-02-02", ipcaPontosBase: 450 });
    expect(r).toMatchObject({ permitido: true, valorAtualCentavos: 14900, novoValorCentavos: 15571, podeValerEm: "2027-03-04" }); // 149,00 × 1,045 = 155,705 → 155,71
  });

  it("Plano B: aviso com menos de 30 dias, ou IPCA nulo/negativo, não reajusta nem reduz o preço", () => {
    const curto = calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 14900, inicio: INICIO, aplicarEm: "2027-03-04", avisadoEm: "2027-02-05", ipcaPontosBase: 450 });
    expect(curto).toMatchObject({ permitido: false, novoValorCentavos: 14900 });
    expect(curto.motivo).toContain(`${DIAS_AVISO_REAJUSTE} dias`);
    for (const ipca of [0, -100, -1]) {
      const r = calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 14900, inicio: INICIO, aplicarEm: "2028-03-04", avisadoEm: "2028-01-01", ipcaPontosBase: ipca });
      expect(r, String(ipca)).toMatchObject({ permitido: false, novoValorCentavos: 14900 });
    }
  });

  it("valida as entradas", () => {
    expect(() => calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 0, inicio: INICIO, aplicarEm: "2028-03-04", avisadoEm: "2028-01-01", ipcaPontosBase: 1 })).toThrow();
    expect(() => calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 100, inicio: "04/03/2026", aplicarEm: "2028-03-04", avisadoEm: "2028-01-01", ipcaPontosBase: 1 })).toThrow(/inicio/);
    expect(() => calcularReajuste({ plano: "MENSAL", valorAtualCentavos: 100, inicio: INICIO, aplicarEm: "2028-03-04", avisadoEm: "2028-01-01", ipcaPontosBase: 1.5 })).toThrow();
  });
});

describe("multa de 20% por rescisão antecipada (calculada, demonstrável e SEM cobrança automática)", () => {
  it("rescisão no meio do período mínimo: 20% sobre o saldo das mensalidades que vencem depois", () => {
    const d = calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: "2026-08-10" });
    // vencimentos: 04/03, 04/04, 04/05, 04/06, 04/07, 04/08 já vencidos; restam 04/09 a 04/02 (parcelas 7 a 12)
    expect(d.parcelasRestantes.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(d.parcelasRestantes[0]).toEqual({ numero: 7, vencimento: "2026-09-04", valorCentavos: V });
    expect(d.parcelasRestantes[5].vencimento).toBe("2027-02-04");
    expect(d.saldoCentavos).toBe(6 * V);
    expect(d.multaCentavos).toBe(11880); // 20% de R$ 594,00
    expect(d.percentual).toBe(PERCENTUAL_MULTA_RESCISAO);
    expect(d.percentual).toBe(20);
  });

  it("nunca cria cobrança: o demonstrativo declara cobrancaAutomatica = false e a memória explica o cálculo passo a passo", () => {
    const d = calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: "2026-08-10" });
    expect(d.cobrancaAutomatica).toBe(false);
    const m = d.memoria.join("\n");
    for (const t of ["Início do contrato: 04/03/2026", "12 mensalidades de R$ 99,00", "Data efetiva da rescisão: 10/08/2026", "nº 7 (04/09/2026)", "Saldo: 6 × R$ 99,00 = R$ 594,00", "Multa: 20% de R$ 594,00 = R$ 118,80", "nenhuma cobrança é criada automaticamente"]) expect(m).toContain(t);
  });

  it("no dia do início restam 11 parcelas (a 1ª vence no mesmo dia e não é 'restante')", () => {
    const d = calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: INICIO });
    expect(d.parcelasRestantes).toHaveLength(11);
    expect(d.parcelasRestantes[0].numero).toBe(2);
    expect(d.multaCentavos).toBe(Math.floor((11 * V * 20 + 50) / 100)); // 21.780
    expect(d.multaCentavos).toBe(21780);
  });

  it("depois do compromisso inicial (12 meses) não há multa: nada resta", () => {
    for (const data of ["2027-02-04", "2027-02-05", "2027-03-04", "2028-01-01"]) {
      const d = calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: data });
      expect(d, data).toMatchObject({ parcelasRestantes: [], saldoCentavos: 0, multaCentavos: 0 });
      expect(d.memoria.join(" ")).toContain("compromisso inicial foi cumprido");
    }
  });

  it("a mesma regra para os dois planos (o período mínimo é de 12 meses em ambos) e para âncora no fim do mês", () => {
    const d = calcularMultaRescisao({ valorMensalCentavos: 14900, inicio: "2026-01-31", dataEfetiva: "2026-02-28" });
    expect(d.parcelasRestantes.map((p) => p.vencimento).slice(0, 3)).toEqual(["2026-03-31", "2026-04-30", "2026-05-31"]); // 02-28 já venceu
    expect(d.parcelasRestantes).toHaveLength(10);
  });

  it("arredonda ao centavo com inteiros (meio centavo para cima)", () => {
    const um = (valor: number) => calcularMultaRescisao({ valorMensalCentavos: valor, inicio: "2026-01-01", dataEfetiva: "2026-11-30" }); // só a 12ª parcela resta
    expect(um(1000).multaCentavos).toBe(200);
    expect(um(1003).multaCentavos).toBe(201); // 200,6 → 201
    expect(um(1007).multaCentavos).toBe(201); // 201,4 → 201
    expect(um(1008).multaCentavos).toBe(202); // 201,6 → 202
    expect(um(1005).multaCentavos).toBe(201); // 201,0
    expect(um(1002).multaCentavos).toBe(200); // 200,4 → 200
    expect(um(1003).parcelasRestantes).toHaveLength(1);
  });

  it("recusa datas e valores inválidos (rescisão antes do início, valor zero)", () => {
    expect(() => calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: "2026-03-03" })).toThrow(/anterior ao início/);
    expect(() => calcularMultaRescisao({ valorMensalCentavos: 0, inicio: INICIO, dataEfetiva: "2026-08-10" })).toThrow();
    expect(() => calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: "ontem" })).toThrow();
  });
});

describe("descontinuação definitiva pela SYSGC (Cláusula 14)", () => {
  /** 12 parcelas ancoradas; `pagas` = números já pagos. */
  const parcelas = (pagas: number[], valor = V): ParcelaContrato[] => gerarCronograma(INICIO, 12).map((p) => ({ numero: p.numero, vencimento: p.vencimento, valorCentavos: valor, paga: pagas.includes(p.numero) }));

  it("EXEMPLO DA CLÁUSULA: 6 meses utilizados e encerramento antes do 7º mês → não paga as 6 parcelas futuras, sem indenização, sem restituir nada", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6]), dataEncerramento: "2026-09-01" });
    expect(r.dispensadas.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(r.totalDispensadoCentavos).toBe(6 * V);
    expect(r.restituir).toEqual([]);
    expect(r.totalRestituirCentavos).toBe(0);
    expect(r.utilizadas.map((p) => p.numero)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.multaCentavos).toBe(0);
    expect(r.indenizacaoCentavos).toBe(0);
    expect(r.vencidasNaoPagas).toEqual([]);
  });

  it("período já pago e que não poderá ser usado: devolução INTEGRAL; as demais parcelas futuras seguem dispensadas", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7]), dataEncerramento: "2026-09-01" }); // a 7ª (vence 04/09) já estava paga
    expect(r.restituir.map((p) => p.numero)).toEqual([7]);
    expect(r.totalRestituirCentavos).toBe(V); // integral, não proporcional
    expect(r.dispensadas.map((p) => p.numero)).toEqual([8, 9, 10, 11, 12]);
    expect(r.totalDispensadoCentavos).toBe(5 * V);
    expect(r.multaCentavos + r.indenizacaoCentavos).toBe(0);
  });

  it("NENHUMA restituição de período já utilizado (iniciado no dia do encerramento ou antes), mesmo pago", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7]), dataEncerramento: "2026-09-04" }); // período da 7ª começa no próprio dia do encerramento
    expect(r.restituir).toEqual([]);
    expect(r.totalRestituirCentavos).toBe(0);
    expect(r.utilizadas.map((p) => p.numero)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const depois = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7]), dataEncerramento: "2026-09-03" }); // um dia antes: o 7º período não começou
    expect(depois.restituir.map((p) => p.numero)).toEqual([7]);
  });

  it("parcelas de período JÁ utilizado e não pagas continuam em aberto: não se confundem com 'parcelas futuras'", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 4]), dataEncerramento: "2026-06-10" }); // 3ª (04/05) ficou sem pagar
    expect(r.vencidasNaoPagas.map((p) => p.numero)).toEqual([3]); // vence 04/05, período já utilizado: segue devida
    expect(r.dispensadas.map((p) => p.numero)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]); // 5ª vence 04/07: período posterior ao encerramento
    expect(r.memoria.join(" ")).toContain("continua(m) em aberto");
  });

  it("encerramento depois do fim do contrato: nada a dispensar e nada a restituir", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]), dataEncerramento: "2027-06-01" });
    expect(r).toMatchObject({ restituir: [], dispensadas: [], totalRestituirCentavos: 0, totalDispensadoCentavos: 0 });
    expect(r.utilizadas).toHaveLength(12);
  });

  it("encerramento logo no começo: tudo que foi pago por períodos futuros é devolvido integralmente", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4]), dataEncerramento: "2026-03-10" }); // 1ª já em uso; 2ª a 4ª pagas adiantadas
    expect(r.utilizadas.map((p) => p.numero)).toEqual([1]);
    expect(r.restituir.map((p) => p.numero)).toEqual([2, 3, 4]);
    expect(r.totalRestituirCentavos).toBe(3 * V);
    expect(r.dispensadas).toHaveLength(8);
  });

  it("só calcula: o resultado é um objeto puro, sem ação de restituir ou cobrar", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2]), dataEncerramento: "2026-05-01" });
    expect(Object.keys(r).sort()).toEqual(["dataEncerramento", "dispensadas", "emCurso", "indenizacaoCentavos", "memoria", "multaCentavos", "restituir", "totalDispensadoCentavos", "totalRestituirCentavos", "utilizadas", "vencidasNaoPagas"]);
    expect(r.memoria.join(" ")).toContain("apenas calculado");
  });

  it("valida as entradas", () => {
    expect(() => calcularDescontinuacao({ parcelas: parcelas([]), dataEncerramento: "x" })).toThrow();
    expect(() => calcularDescontinuacao({ parcelas: [{ numero: 1, vencimento: "2026-03-04", valorCentavos: 0, paga: true }], dataEncerramento: "2026-05-01" })).toThrow();
  });
});
