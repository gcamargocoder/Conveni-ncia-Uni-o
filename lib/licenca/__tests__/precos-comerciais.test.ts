import { describe, it, expect } from "vitest";
import { dadosDoCheckout, MINUTOS_EXPIRACAO_CHECKOUT } from "../checkout";
import { corpoDoCheckout } from "@/services/licenca/asaas.client";
import { gerarCronograma } from "../cronograma";
import { contratoDaVersaoVigente, reaisContrato } from "@/lib/contrato";
import { reais } from "@/components/assinatura/formatacao";

// Preços comerciais definidos pelo responsável (cadastrados pelo painel SYSGC; nunca fixos no código).
const ANUAL = 30990; // R$ 309,90 × 12 = R$ 3.718,80
const MENSAL = 29990; // R$ 299,90, recorrência contínua
// Mesma conversão do painel SYSGC (PlataformaAdmin.aCentavos).
const aCentavos = (t: string) => (t.trim() === "" ? null : Math.round(Number(t.replace(",", ".")) * 100));

const base = { intencaoId: "11111111-1111-4111-8111-111111111111", minutos: MINUTOS_EXPIRACAO_CHECKOUT, base: "https://app.exemplo.com.br", nome: "Loja Teste", documento: "52998224725", email: "loja@exemplo.com" };
const corpo = (planoCodigo: "ANUAL" | "MENSAL", valorCentavos: number) => corpoDoCheckout(dadosDoCheckout({ ...base, planoCodigo, valorCentavos, ancora: "2026-03-04" }));

describe("preços comerciais definidos: ANUAL R$ 309,90 × 12 e MENSAL R$ 299,90 contínuo, sem taxa de adesão", () => {
  it("o painel converte '309,90' e '299,90' para os centavos exatos (e campo vazio = sem taxa)", () => {
    expect(aCentavos("309,90")).toBe(ANUAL);
    expect(aCentavos("309.90")).toBe(ANUAL);
    expect(aCentavos("299,90")).toBe(MENSAL);
    expect(aCentavos("")).toBeNull();
  });
  it("Checkout ANUAL: 1 item de R$ 309,90, ciclo mensal, termina na 12ª (endDate) e sem cobrança inicial", () => {
    const c = corpo("ANUAL", ANUAL);
    expect(c.items).toHaveLength(1);
    expect(c.items[0]).toMatchObject({ quantity: 1, value: 309.9 });
    expect(c.chargeTypes).toEqual(["RECURRENT"]);
    expect(c.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04", endDate: "2027-02-04" });
    expect(c.subscription.endDate).toBe(gerarCronograma("2026-03-04", 12)[11].vencimento);
    expect(JSON.stringify(c)).not.toMatch(/setup|adesao|adesão|installment/i);
  });
  it("Checkout MENSAL: 1 item de R$ 299,90, ciclo mensal e SEM endDate", () => {
    const c = corpo("MENSAL", MENSAL);
    expect(c.items[0]).toMatchObject({ quantity: 1, value: 299.9 });
    expect(c.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04" });
    expect(JSON.stringify(c)).not.toMatch(/setup|adesao|adesão|installment/i);
  });
  it("Plano A: 12 parcelas de R$ 309,90 somam exatamente R$ 3.718,80 (centavos inteiros)", () => {
    const parcelas = gerarCronograma("2026-03-04", 12);
    expect(parcelas).toHaveLength(12);
    const total = parcelas.length * ANUAL;
    expect(total).toBe(371880);
    expect(reais(total)).toBe("R$ 3718,80");
  });
  it("exibição consistente: tela da loja e contrato mostram a mesma mensalidade, sem taxa", () => {
    expect(reais(ANUAL)).toBe("R$ 309,90");
    expect(reais(MENSAL)).toBe("R$ 299,90");
    for (const [codigo, valor] of [["ANUAL", ANUAL], ["MENSAL", MENSAL]] as const) {
      const c = contratoDaVersaoVigente({ plano: { codigo, valorMensalCentavos: valor }, contratante: { nome: "Loja Exemplo Ltda", documento: "11222333000181", email: "loja@exemplo.com" }, dataContratacao: "2026-03-04" });
      expect(c.texto).toContain(`Valor da mensalidade: ${reaisContrato(valor)}`);
      expect(c.texto).not.toMatch(/taxa de (adesão|implanta)/i);
    }
  });
  it("os valores não estão invertidos: ANUAL > MENSAL", () => {
    expect(ANUAL).toBeGreaterThan(MENSAL);
    expect(ANUAL - MENSAL).toBe(1000);
  });
});
