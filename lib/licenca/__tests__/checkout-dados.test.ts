import { describe, it, expect } from "vitest";
import { dadosDoCheckout, MINUTOS_EXPIRACAO_CHECKOUT } from "../checkout";
import { corpoDoCheckout, linkDoCheckoutValido } from "@/services/licenca/asaas.client";
import { gerarCronograma } from "../cronograma";

const base = { intencaoId: "11111111-1111-4111-8111-111111111111", valorCentavos: 15000, minutos: MINUTOS_EXPIRACAO_CHECKOUT, base: "https://app.exemplo.com.br", nome: "Loja Teste", documento: "52998224725", email: "loja@exemplo.com" };
const corpo = (planoCodigo: "ANUAL" | "MENSAL", ancora: string) => corpoDoCheckout(dadosDoCheckout({ ...base, planoCodigo, ancora }));

describe("corpo do Checkout enviado ao Asaas (POST /v3/checkouts)", () => {
  it("cartão de crédito, cobrança recorrente mensal, valor decidido no servidor e sem dados de cartão", () => {
    const c = corpo("MENSAL", "2026-03-04");
    expect(c.billingTypes).toEqual(["CREDIT_CARD"]);
    expect(c.chargeTypes).toEqual(["RECURRENT"]);
    expect(c.subscription.cycle).toBe("MONTHLY");
    expect(c.items).toHaveLength(1);
    expect(c.items[0]).toMatchObject({ quantity: 1, value: 150, externalReference: base.intencaoId });
    expect(c.externalReference).toBe(base.intencaoId);
    expect(c.minutesToExpire).toBeGreaterThanOrEqual(10);
    expect(c.minutesToExpire).toBeLessThanOrEqual(1440);
    const json = JSON.stringify(c);
    expect(json).not.toMatch(/creditCard|ccv|cvv|holderName|expiryMonth/i);
  });
  it("URLs de retorno de sucesso, cancelamento e expiração; limites do schema (nome ≤ 30, descrição ≤ 150)", () => {
    for (const plano of ["ANUAL", "MENSAL"] as const) {
      const c = corpo(plano, "2026-03-04");
      expect(c.callback).toEqual({ successUrl: "https://app.exemplo.com.br/assinatura?checkout=sucesso", cancelUrl: "https://app.exemplo.com.br/assinatura?checkout=cancelado", expiredUrl: "https://app.exemplo.com.br/assinatura?checkout=expirado" });
      expect(c.items[0].name.length).toBeLessThanOrEqual(30);
      expect(c.items[0].description.length).toBeLessThanOrEqual(150);
    }
  });
  it("Plano B (recorrência contínua): SEM endDate — nenhum encerramento automático depois de 12 meses", () => {
    const c = corpo("MENSAL", "2026-03-04");
    expect(c.subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04" });
    expect("endDate" in c.subscription).toBe(false);
  });
  it("Plano A (anual fechado): endDate = vencimento da 12ª mensalidade; nextDueDate = âncora", () => {
    expect(corpo("ANUAL", "2026-03-04").subscription).toEqual({ cycle: "MONTHLY", nextDueDate: "2026-03-04", endDate: "2027-02-04" });
    const venc12 = gerarCronograma("2026-03-04", 12)[11].vencimento;
    expect(corpo("ANUAL", "2026-03-04").subscription.endDate).toBe(venc12);
  });
  it.each([
    ["2026-01-28", "2026-12-28"],
    ["2026-01-29", "2026-12-29"],
    ["2026-01-30", "2026-12-30"],
    ["2026-01-31", "2026-12-31"],
    ["2026-03-31", "2027-02-28"], // 12ª em fevereiro de ano comum: último dia do mês
    ["2027-03-31", "2028-02-29"], // 12ª em fevereiro BISSEXTO
    ["2028-02-29", "2029-01-29"], // contratado em 29/02 (bissexto)
    ["2026-12-31", "2027-11-30"], // virada de ano
  ])("Plano A contratado em %s: endDate (12ª mensalidade) = %s e coincide com o cronograma interno", (ancora, esperado) => {
    const c = corpo("ANUAL", ancora);
    expect(c.subscription.nextDueDate).toBe(ancora);
    expect(c.subscription.endDate).toBe(esperado);
    expect(esperado).toBe(gerarCronograma(ancora, 12)[11].vencimento);
  });
  it("primeiro vencimento IGUAL à data atual (a âncora é o dia da contratação)", () => {
    expect(corpo("MENSAL", "2026-06-15").subscription.nextDueDate).toBe("2026-06-15");
  });
  it("customerData leva só nome, CPF/CNPJ e e-mail; e-mail ausente não é enviado", () => {
    const c = corpoDoCheckout(dadosDoCheckout({ ...base, email: null, planoCodigo: "MENSAL", ancora: "2026-03-04" }));
    expect(c.customerData).toEqual({ name: "Loja Teste", cpfCnpj: "52998224725" });
  });
});

describe("link do Checkout devolvido pelo Asaas", () => {
  it("só aceita HTTPS em domínio do Asaas (nunca redireciona o cliente para um link arbitrário)", () => {
    expect(linkDoCheckoutValido("https://sandbox.asaas.com/checkoutSession/show/abc")).toBe(true);
    expect(linkDoCheckoutValido("https://asaas.com/checkoutSession/show?id=abc")).toBe(true);
    expect(linkDoCheckoutValido("http://sandbox.asaas.com/checkoutSession/show/abc")).toBe(false);
    expect(linkDoCheckoutValido("https://asaas.com.malicioso.com/x")).toBe(false);
    expect(linkDoCheckoutValido("https://evilasaas.com/x")).toBe(false);
    expect(linkDoCheckoutValido("javascript:alert(1)")).toBe(false);
    expect(linkDoCheckoutValido(undefined)).toBe(false);
    expect(linkDoCheckoutValido("https://sandbox.asaas.com/" + "a".repeat(600))).toBe(false);
  });
});
