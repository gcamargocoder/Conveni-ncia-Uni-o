import { describe, expect, it } from "vitest";
import { DIAS_ARREPENDIMENTO, calcularDescontinuacao, calcularMultaRescisao, dentroDoArrependimento, type ParcelaContrato } from "../regras";
import { gerarCronograma, somarDiasIso } from "@/lib/licenca/cronograma";

const INICIO = "2026-03-04";
const V = 9900;

describe("direito de arrependimento: 7 dias corridos da contratação (não é rescisão antecipada)", () => {
  it("vale do dia da contratação até o 7º dia seguinte, inclusive; antes ou depois não", () => {
    expect(DIAS_ARREPENDIMENTO).toBe(7);
    expect(dentroDoArrependimento(INICIO, "2026-03-04")).toBe(true);
    expect(dentroDoArrependimento(INICIO, "2026-03-10")).toBe(true);
    expect(dentroDoArrependimento(INICIO, "2026-03-11")).toBe(true); // 7 dias depois
    expect(dentroDoArrependimento(INICIO, "2026-03-12")).toBe(false);
    expect(dentroDoArrependimento(INICIO, "2026-03-03")).toBe(false);
    expect(somarDiasIso(INICIO, DIAS_ARREPENDIMENTO)).toBe("2026-03-11");
  });
  it("valida as datas", () => {
    expect(() => dentroDoArrependimento("04/03/2026", "2026-03-05")).toThrow();
  });
});

describe("a multa de 20% é a MESMA para os dois planos e só existe antes de completar os 12 meses", () => {
  it("mesma conta para qualquer valor mensal e início: depende só de valor, início e data efetiva", () => {
    for (const valor of [9900, 14900]) {
      const d = calcularMultaRescisao({ valorMensalCentavos: valor, inicio: INICIO, dataEfetiva: "2026-08-10" });
      expect(d.parcelasRestantes).toHaveLength(6);
      expect(d.multaCentavos).toBe(Math.floor((6 * valor * 20 + 50) / 100));
    }
  });
  it("o saldo das restantes diminui mês a mês e chega a zero ao cumprir os 12 meses", () => {
    const multas = gerarCronograma(INICIO, 13).map((p) => calcularMultaRescisao({ valorMensalCentavos: V, inicio: INICIO, dataEfetiva: p.vencimento }).multaCentavos);
    for (let i = 1; i < multas.length; i++) expect(multas[i]).toBeLessThanOrEqual(multas[i - 1]);
    expect(multas[0]).toBe(Math.floor((11 * V * 20 + 50) / 100));
    expect(multas[11]).toBe(0); // no vencimento da 12ª não resta mensalidade
    expect(multas[12]).toBe(0);
  });
});

describe("descontinuação: restituição INTEGRAL da mensalidade (nunca proporcional por dia)", () => {
  const parcelas = (pagas: number[], valor = V): ParcelaContrato[] => gerarCronograma(INICIO, 12).map((p) => ({ numero: p.numero, vencimento: p.vencimento, valorCentavos: valor, paga: pagas.includes(p.numero) }));

  it("EXEMPLO 1: pagou a mensalidade do novo período e o sistema encerra antes de ele começar → devolve 100% dessa mensalidade", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7, 8]), dataEncerramento: "2026-09-20" }); // a 8ª (vence 04/10) foi paga e o período não será disponibilizado
    expect(r.restituir.map((p) => p.numero)).toEqual([8]);
    expect(r.restituir[0].valorCentavos).toBe(V); // a mensalidade INTEIRA
    expect(r.totalRestituirCentavos).toBe(V);
    expect(r.utilizadas.map((p) => p.numero)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("EXEMPLO 2: 6 meses usados e encerramento antes do 7º período — sem indenização pelos 6 futuros não pagos; se o 7º foi pago e não será usado, devolve integral", () => {
    const semPagar7 = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6]), dataEncerramento: "2026-09-01" });
    expect(semPagar7).toMatchObject({ totalRestituirCentavos: 0, totalDispensadoCentavos: 6 * V, multaCentavos: 0, indenizacaoCentavos: 0 });
    expect(semPagar7.dispensadas).toHaveLength(6);
    const pagou7 = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7]), dataEncerramento: "2026-09-01" });
    expect(pagou7.restituir.map((p) => p.numero)).toEqual([7]);
    expect(pagou7.totalRestituirCentavos).toBe(V);
    expect(pagou7.dispensadas).toHaveLength(5);
  });

  it("NUNCA é proporcional por dia: para qualquer data de encerramento o total devolvido é um número INTEIRO de mensalidades", () => {
    const pagas = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
    let dia = "2026-03-01";
    for (let i = 0; i < 420; i++, dia = somarDiasIso(dia, 1)) {
      const r = calcularDescontinuacao({ parcelas: parcelas(pagas, 9999), dataEncerramento: dia });
      expect(r.totalRestituirCentavos % 9999, dia).toBe(0);
      for (const p of r.restituir) expect(p.valorCentavos, `${dia} parcela ${p.numero}`).toBe(9999);
      expect(r.restituir.length + r.utilizadas.length).toBe(12); // cada parcela paga é INTEIRAMENTE devolvida ou INTEIRAMENTE utilizada
    }
  });

  it("a mensalidade do período em curso no encerramento NÃO é fracionada: conta como utilizada e fica sinalizada, sem devolução parcial", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4, 5, 6, 7]), dataEncerramento: "2026-09-20" }); // o 7º período (04/09 a 04/10) estava em curso
    expect(r.emCurso.map((p) => p.numero)).toEqual([7]);
    expect(r.utilizadas.map((p) => p.numero)).toContain(7);
    expect(r.restituir).toEqual([]);
    expect(r.totalRestituirCentavos).toBe(0);
    expect(r.memoria.join(" ")).toContain("não há restituição proporcional por dia");
    // no dia em que o período seguinte começa, o anterior já terminou: nada em curso
    expect(calcularDescontinuacao({ parcelas: parcelas([1, 2, 3]), dataEncerramento: "2026-06-03" }).emCurso.map((p) => p.numero)).toEqual([3]); // o período da 3ª termina em 04/06
    expect(calcularDescontinuacao({ parcelas: parcelas([1, 2, 3]), dataEncerramento: "2026-06-05" }).memoria.join(" ")).toContain("Nenhum período pago estava em curso");
  });

  it("períodos efetivamente utilizados: nenhuma restituição; futuros não pagos: dispensados e sem indenização; nunca multa ao cliente", () => {
    const r = calcularDescontinuacao({ parcelas: parcelas([1, 2, 3, 4]), dataEncerramento: "2026-08-15" });
    expect(r.restituir).toEqual([]);
    expect(r.utilizadas.map((p) => p.numero)).toEqual([1, 2, 3, 4]);
    expect(r.dispensadas.map((p) => p.numero)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(r.vencidasNaoPagas.map((p) => p.numero)).toEqual([5, 6]); // 04/07 e 04/08 já iniciaram e não foram pagas: dívida de período utilizado
    expect(r.multaCentavos).toBe(0);
    expect(r.indenizacaoCentavos).toBe(0);
  });
});
