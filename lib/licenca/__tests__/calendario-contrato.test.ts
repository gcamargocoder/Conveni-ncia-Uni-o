import { describe, it, expect } from "vitest";
import { fimDoContratoAnual, gerarCronograma, somarMeses } from "../cronograma";
import { MESES_PRAZO_MINIMO, prazoMinimoAte, prazoMinimoCumprido, ROTULO_PLANO, rotuloDoPlano } from "../contrato";
import { hojeLocal } from "@/lib/utils/fuso";

const venc = (ancora: string, n: number) => gerarCronograma(ancora, n).map((p) => p.vencimento);

describe("vencimentos acompanham o dia da contratação (âncora)", () => {
  it("dia 15: todo dia 15, incluindo a virada de ano", () => {
    expect(venc("2026-11-15", 5)).toEqual(["2026-11-15", "2026-12-15", "2027-01-15", "2027-02-15", "2027-03-15"]);
  });

  it("dia 31: fevereiro (ano comum) no dia 28, março VOLTA ao 31, abril no 30, e assim por diante", () => {
    expect(venc("2026-01-31", 12)).toEqual([
      "2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31", "2026-06-30",
      "2026-07-31", "2026-08-31", "2026-09-30", "2026-10-31", "2026-11-30", "2026-12-31",
    ]);
  });

  it("dia 30: fevereiro no último dia, março volta ao 30 (e meses de 31 dias seguem no 30)", () => {
    expect(venc("2026-01-30", 4)).toEqual(["2026-01-30", "2026-02-28", "2026-03-30", "2026-04-30"]);
    expect(venc("2026-07-30", 3)).toEqual(["2026-07-30", "2026-08-30", "2026-09-30"]);
  });

  it("dia 29: fevereiro de ano comum no 28; em ano bissexto no 29", () => {
    expect(venc("2026-01-29", 3)).toEqual(["2026-01-29", "2026-02-28", "2026-03-29"]);
    expect(venc("2028-01-29", 3)).toEqual(["2028-01-29", "2028-02-29", "2028-03-29"]);
  });

  it("ano BISSEXTO: 31/01/2028 → 29/02/2028 → 31/03/2028; 30/01/2028 → 29/02/2028 → 30/03/2028", () => {
    expect(venc("2028-01-31", 3)).toEqual(["2028-01-31", "2028-02-29", "2028-03-31"]);
    expect(venc("2028-01-30", 3)).toEqual(["2028-01-30", "2028-02-29", "2028-03-30"]);
    expect(somarMeses("2024-01-31", 1)).toBe("2024-02-29");
  });

  it("contratação em 29/02 (bissexto): a âncora é o 29; nos anos comuns vence 28/02 e nos meses normais volta ao 29", () => {
    expect(venc("2028-02-29", 3)).toEqual(["2028-02-29", "2028-03-29", "2028-04-29"]);
    expect(somarMeses("2028-02-29", 12)).toBe("2029-02-28");
    expect(somarMeses("2028-02-29", 48)).toBe("2032-02-29");
  });

  it("virada de ano com dia 31: 31/12 → 31/01 → 28/02 → 31/03", () => {
    expect(venc("2026-12-31", 4)).toEqual(["2026-12-31", "2027-01-31", "2027-02-28", "2027-03-31"]);
  });

  it("cada vencimento vem da âncora ORIGINAL, não do vencimento anterior (sem 'arrasto' do dia)", () => {
    const encadeado = (ancora: string, n: number) => {
      const lista = [ancora];
      for (let i = 1; i < n; i++) lista.push(somarMeses(lista[i - 1], 1)); // o jeito ERRADO (a partir do anterior)
      return lista;
    };
    const certo = venc("2026-01-31", 5);
    expect(encadeado("2026-01-31", 5)).toEqual(["2026-01-31", "2026-02-28", "2026-03-28", "2026-04-28", "2026-05-28"]); // arrasta
    expect(certo).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]); // não arrasta
  });

  it("a 12ª parcela do plano fechado vence 11 meses depois da âncora e o contrato termina 12 meses depois", () => {
    expect(venc("2026-01-31", 12)[11]).toBe("2026-12-31");
    expect(fimDoContratoAnual("2026-01-31")).toBe("2027-01-31");
    expect(fimDoContratoAnual("2027-08-31")).toBe("2028-08-31");
  });

  it("a primeira parcela vence NA data da âncora (sem deslocamento)", () => {
    for (const d of ["2026-01-15", "2026-01-30", "2026-01-31", "2028-02-29"]) expect(venc(d, 1)[0]).toBe(d);
  });
});

describe("a data da contratação é o dia civil de São Paulo, nunca o dia em UTC", () => {
  it("23h30 em São Paulo (02h30 UTC do dia seguinte) ainda é o dia anterior; 00h00 em São Paulo (03h00 UTC) já é o dia novo", () => {
    expect(hojeLocal(new Date("2026-03-01T02:30:00Z"))).toBe("2026-02-28");
    expect(hojeLocal(new Date("2026-03-01T02:59:59Z"))).toBe("2026-02-28");
    expect(hojeLocal(new Date("2026-03-01T03:00:00Z"))).toBe("2026-03-01");
    expect(hojeLocal(new Date("2026-03-01T15:00:00Z"))).toBe("2026-03-01");
  });
  it("virada de ano e de mês em UTC não adianta nem atrasa a âncora", () => {
    expect(hojeLocal(new Date("2027-01-01T01:00:00Z"))).toBe("2026-12-31");
    expect(hojeLocal(new Date("2026-05-01T02:00:00Z"))).toBe("2026-04-30");
    // 31/03 às 23h em São Paulo = 01/04 02h UTC: a âncora é 31/03 e o 1º vencimento também
    const ancora = hojeLocal(new Date("2026-04-01T02:00:00Z"));
    expect(ancora).toBe("2026-03-31");
    expect(venc(ancora, 2)).toEqual(["2026-03-31", "2026-04-30"]);
  });
});

describe("prazo mínimo de 12 meses (Plano B — recorrência contínua)", () => {
  it("o prazo mínimo é de 12 meses para os dois planos e termina na âncora + 12 meses", () => {
    expect(MESES_PRAZO_MINIMO).toBe(12);
    expect(prazoMinimoAte("2026-03-15")).toBe("2027-03-15");
    expect(prazoMinimoAte("2026-01-31")).toBe("2027-01-31");
    expect(prazoMinimoAte("2028-02-29")).toBe("2029-02-28"); // âncora 29/02: no ano comum, último dia
  });
  it("cancelamento só a partir do dia em que o prazo mínimo termina (o dia anterior ainda é bloqueado)", () => {
    expect(prazoMinimoCumprido("2026-03-15", "2027-03-14")).toBe(false);
    expect(prazoMinimoCumprido("2026-03-15", "2027-03-15")).toBe(true);
    expect(prazoMinimoCumprido("2026-03-15", "2027-03-16")).toBe(true);
    expect(prazoMinimoCumprido("2026-03-15", "2026-03-15")).toBe(false);
    expect(prazoMinimoCumprido("2026-03-15", "2026-12-31")).toBe(false);
  });
  it("rótulos comerciais dos dois planos", () => {
    expect(rotuloDoPlano("ANUAL")).toBe("Plano anual fechado");
    expect(rotuloDoPlano("MENSAL")).toBe("Plano anual com recorrência contínua");
    expect(ROTULO_PLANO.ANUAL.descricao).toMatch(/12 meses/);
    expect(ROTULO_PLANO.MENSAL.descricao).toMatch(/Prazo mínimo de 12 meses/);
    expect(rotuloDoPlano("OUTRO")).toBe("OUTRO");
  });
});
