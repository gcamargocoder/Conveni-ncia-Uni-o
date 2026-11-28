import { describe, it, expect } from "vitest";
import {
  aplicarDescontoItem,
  aplicarDescontoVenda,
  calcularVenda,
  descontoUnitarioCentavos,
  modoDoCarrinho,
  removerDescontoItem,
  removerDescontosDosItens,
  MENSAGEM_BLOQUEIO_ITEM,
  MENSAGEM_BLOQUEIO_VENDA,
} from "../desconto";
import { adicionarItem, alterarQuantidade, calcularTotal, removerItem, type ItemCarrinho } from "../carrinho";

const CERVEJA = { produto_id: "cerveja", nome: "Cerveja Antarctica 350 ml", preco_unitario: 5 };
const COCA = { produto_id: "coca", nome: "Coca-Cola 2 L", preco_unitario: 10 };

function carrinhoBase(): ItemCarrinho[] {
  return adicionarItem(adicionarItem([], CERVEJA, 3), COCA, 1);
}

describe("desconto por produto (ITEM)", () => {
  it("exemplo do enunciado: 3 cervejas de R$ 5 com R$ 1 de desconto = R$ 12; Coca sem desconto; total R$ 22", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 1 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const calc = calcularVenda(r.valor);
    expect(calc.modo).toBe("ITEM");
    expect(calc.erros).toEqual([]);
    const [cerveja, coca] = calc.linhas;
    expect(cerveja).toMatchObject({ preco_original_centavos: 500, desconto_unitario_centavos: 100, preco_final_centavos: 400, total_final_centavos: 1200, desconto_linha_centavos: 300 });
    expect(coca).toMatchObject({ preco_original_centavos: 1000, desconto_unitario_centavos: 0, preco_final_centavos: 1000, total_final_centavos: 1000 });
    expect(calc.subtotal_centavos).toBe(2500);
    expect(calc.desconto_total_centavos).toBe(300);
    expect(calc.total_centavos).toBe(2200);
    // O preço original do cadastro permanece intacto no item.
    expect(r.valor[0].preco_unitario).toBe(5);
    expect(r.valor[1].preco_unitario).toBe(10);
  });

  it("desconto percentual por unidade (10% de R$ 5,00 = R$ 0,50)", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "percentual", valor: 10 });
    expect(r.ok && calcularVenda(r.valor).linhas[0]).toMatchObject({ desconto_unitario_centavos: 50, preco_final_centavos: 450, total_final_centavos: 1350 });
  });

  it("desconto em mais de um produto; cada um só afeta a própria linha", () => {
    let itens = carrinhoBase();
    const a = aplicarDescontoItem(itens, null, "cerveja", { tipo: "valor", valor: 1 });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    const b = aplicarDescontoItem(a.valor, null, "coca", { tipo: "percentual", valor: 20 });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    itens = b.valor;
    const calc = calcularVenda(itens);
    expect(calc.linhas.map((l) => l.total_final_centavos)).toEqual([1200, 800]);
    expect(calc.total_centavos).toBe(2000);
    expect(calc.modo).toBe("ITEM");
  });

  it("alterar a quantidade recalcula a linha e mantém o desconto por unidade", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    const mais = alterarQuantidade(r.valor, "cerveja", 5);
    expect(calcularVenda(mais).linhas[0].total_final_centavos).toBe(2000);
    const menos = alterarQuantidade(r.valor, "cerveja", 1);
    expect(calcularVenda(menos).linhas[0].total_final_centavos).toBe(400);
  });

  it("remover o produto com desconto leva o desconto junto e a venda volta a NONE (sem resíduo)", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    const sem = removerItem(r.valor, "cerveja");
    const calc = calcularVenda(sem);
    expect(calc.modo).toBe("NONE");
    expect(calc.desconto_total_centavos).toBe(0);
    expect(calc.total_centavos).toBe(1000);
  });

  it("remover o desconto restaura os valores originais", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    const volta = removerDescontoItem(r.valor, "cerveja");
    expect(calcularVenda(volta)).toMatchObject({ modo: "NONE", total_centavos: 2500, desconto_total_centavos: 0 });
    expect(calcularVenda(removerDescontosDosItens(r.valor)).total_centavos).toBe(2500);
  });

  it("preço final nunca fica negativo: desconto maior que o preço é recusado", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 5.01 });
    expect(r).toEqual({ ok: false, erro: "O desconto não pode ser maior que o preço do produto." });
    expect(aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "percentual", valor: 100.01 }).ok).toBe(false);
  });

  it("desconto igual ao preço (100%) é aceito na linha, desde que o total da venda seja positivo", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "percentual", valor: 100 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(calcularVenda(r.valor)).toMatchObject({ total_centavos: 1000, erros: [] });
    // venda de um único item totalmente descontado: total zerado, não pode ser paga
    const unico = aplicarDescontoItem([{ ...CERVEJA, quantidade: 1 }], null, "cerveja", { tipo: "percentual", valor: 100 });
    if (!unico.ok) throw new Error("falhou");
    expect(calcularVenda(unico.valor).erros.map((e) => e.codigo)).toContain("total_zerado");
  });

  it("recusa desconto zero, negativo, NaN, tipo desconhecido e mais de 2 casas", () => {
    for (const valor of [0, -1, NaN, Infinity, 0.001]) {
      expect(aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor }).ok).toBe(false);
    }
    expect(aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "percentual", valor: 10.123 }).ok).toBe(false);
    expect(descontoUnitarioCentavos(500, { tipo: "xx", valor: 1 }).ok).toBe(false);
  });

  it("arredonda em centavos sem erro de ponto flutuante (33,33% de R$ 0,10; 15% de R$ 19,90)", () => {
    expect(descontoUnitarioCentavos(10, { tipo: "percentual", valor: 33.33 })).toEqual({ ok: true, centavos: 3 });
    expect(descontoUnitarioCentavos(1990, { tipo: "percentual", valor: 15 })).toEqual({ ok: true, centavos: 299 }); // 298,5 → 299
    // quantidade fracionada (3 casas): 0,350 kg a R$ 19,90 com 15%
    const calc = calcularVenda([{ preco_unitario: 19.9, quantidade: 0.35, desconto: { tipo: "percentual", valor: 15 } }]);
    expect(calc.linhas[0].preco_final_centavos).toBe(1691);
    expect(calc.total_centavos).toBe(Math.round((1691 * 350) / 1000));
  });

  it("soma das linhas fecha com o total (sem diferença de centavo entre linha e venda)", () => {
    const itens = [
      { preco_unitario: 3.33, quantidade: 3, desconto: { tipo: "percentual" as const, valor: 7.5 } },
      { preco_unitario: 0.99, quantidade: 7, desconto: { tipo: "valor" as const, valor: 0.13 } },
    ];
    const calc = calcularVenda(itens);
    expect(calc.erros).toEqual([]);
    expect(calc.linhas.reduce((s, l) => s + l.total_final_centavos, 0)).toBe(calc.total_centavos);
    expect(calc.subtotal_centavos - calc.desconto_itens_centavos).toBe(calc.total_centavos);
  });
});

describe("desconto no total (SALE)", () => {
  it("exemplo do enunciado: 3 cervejas (R$ 15) com R$ 3 no total = R$ 12, preços dos itens intactos", () => {
    const itens = adicionarItem([], CERVEJA, 3);
    const r = aplicarDescontoVenda(itens, { tipo: "valor", valor: 3 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const calc = calcularVenda(itens, r.valor);
    expect(calc).toMatchObject({ modo: "SALE", subtotal_centavos: 1500, desconto_venda_centavos: 300, total_centavos: 1200, erros: [] });
    expect(calc.linhas[0]).toMatchObject({ preco_original_centavos: 500, desconto_unitario_centavos: 0, preco_final_centavos: 500 });
    expect(calcularTotal(itens, r.valor)).toBe(12);
  });

  it("percentual é recalculado sobre o subtotal ATUALIZADO", () => {
    let itens = adicionarItem([], CERVEJA, 3);
    const desc = { tipo: "percentual" as const, valor: 20 };
    expect(calcularVenda(itens, desc)).toMatchObject({ desconto_venda_centavos: 300, total_centavos: 1200 });
    itens = alterarQuantidade(itens, "cerveja", 5);
    expect(calcularVenda(itens, desc)).toMatchObject({ desconto_venda_centavos: 500, total_centavos: 2000 });
    itens = adicionarItem(itens, COCA, 1);
    expect(calcularVenda(itens, desc)).toMatchObject({ desconto_venda_centavos: 700, total_centavos: 2800 });
  });

  it("valor fixo é preservado enquanto válido; se o subtotal cair abaixo dele, pede correção (erro)", () => {
    let itens = adicionarItem(adicionarItem([], CERVEJA, 3), COCA, 1); // R$ 25
    const desc = { tipo: "valor" as const, valor: 20 };
    expect(calcularVenda(itens, desc)).toMatchObject({ total_centavos: 500, erros: [] });
    itens = removerItem(itens, "coca"); // R$ 15 < R$ 20
    const calc = calcularVenda(itens, desc);
    expect(calc.erros.map((e) => e.codigo)).toContain("desconto_excede");
  });

  it("bloqueia desconto maior que o subtotal e aceita exatamente o subtotal só se sobrar total (não sobra: total_zerado)", () => {
    const itens = adicionarItem([], CERVEJA, 3);
    expect(aplicarDescontoVenda(itens, { tipo: "valor", valor: 15.01 })).toEqual({ ok: false, erro: "O desconto não pode ser maior que o subtotal da venda." });
    expect(aplicarDescontoVenda(itens, { tipo: "percentual", valor: 101 }).ok).toBe(false);
    expect(calcularVenda(itens, { tipo: "valor", valor: 15 }).erros.map((e) => e.codigo)).toContain("total_zerado");
  });
});

describe("exclusividade entre as modalidades", () => {
  it("com desconto por produto, o desconto no total é bloqueado", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    expect(aplicarDescontoVenda(r.valor, { tipo: "valor", valor: 2 })).toEqual({ ok: false, erro: MENSAGEM_BLOQUEIO_ITEM });
  });

  it("com desconto no total, o desconto por produto é bloqueado", () => {
    const desc = { tipo: "valor" as const, valor: 2 };
    expect(aplicarDescontoItem(carrinhoBase(), desc, "cerveja", { tipo: "valor", valor: 1 })).toEqual({ ok: false, erro: MENSAGEM_BLOQUEIO_VENDA });
  });

  it("só troca de modalidade depois de remover integralmente a anterior", () => {
    const r = aplicarDescontoItem(carrinhoBase(), null, "cerveja", { tipo: "valor", valor: 1 });
    if (!r.ok) throw new Error("falhou");
    expect(aplicarDescontoVenda(r.valor, { tipo: "valor", valor: 2 }).ok).toBe(false);
    const limpo = removerDescontosDosItens(r.valor);
    expect(modoDoCarrinho(limpo)).toBe("NONE");
    expect(aplicarDescontoVenda(limpo, { tipo: "valor", valor: 2 }).ok).toBe(true);
  });

  it("as DUAS modalidades presentes juntas (payload manipulado) viram erro de cálculo, nunca um total", () => {
    const itens = [{ preco_unitario: 5, quantidade: 3, desconto: { tipo: "valor" as const, valor: 1 } }];
    const calc = calcularVenda(itens, { tipo: "valor", valor: 2 });
    expect(calc.erros.map((e) => e.codigo)).toContain("desconto_combinado");
  });

  it("desconto no total com valor 0 não conta como modalidade (não bloqueia o desconto por produto)", () => {
    const itens = [{ preco_unitario: 5, quantidade: 3, desconto: { tipo: "valor" as const, valor: 1 } }];
    const calc = calcularVenda(itens, { tipo: "valor", valor: 0 });
    expect(calc.erros).toEqual([]);
    expect(calc.modo).toBe("ITEM");
  });
});

describe("compatibilidade", () => {
  it("carrinho sem nenhum campo de desconto calcula exatamente como antes", () => {
    const itens = [
      { preco_unitario: 3.5, quantidade: 3 },
      { preco_unitario: 19.9, quantidade: 0.35 },
    ];
    const calc = calcularVenda(itens);
    expect(calc.modo).toBe("NONE");
    expect(calc.total_centavos).toBe(Math.round(350 * 3) + Math.round((1990 * 350) / 1000));
    expect(calc.subtotal_centavos).toBe(calc.total_centavos);
  });

  it("item com preço ou quantidade inválidos é erro (nunca NaN no total)", () => {
    expect(calcularVenda([{ preco_unitario: NaN, quantidade: 1 }]).erros[0].codigo).toBe("item_invalido");
    expect(calcularVenda([{ preco_unitario: 1, quantidade: 0 }]).erros[0].codigo).toBe("item_invalido");
  });
});
