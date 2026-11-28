import { describe, it, expect } from "vitest";
import { avaliarVendaContraReferencia, totalEmCentavos, validarEstruturaVenda, type ReferenciaVenda, type VendaRecebida } from "../validacao-sincronizacao";

const ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const FUNC = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CERVEJA = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const COCA = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const CAIXA = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function venda(sobrescrever: Partial<VendaRecebida> = {}): VendaRecebida {
  return {
    funcionario_id: FUNC,
    forma_pagamento: "pix",
    caixa_id: CAIXA,
    total: 22,
    itens: [
      { produto_id: CERVEJA, quantidade: 3, preco_unitario: 5, desconto: { tipo: "valor", valor: 1 } },
      { produto_id: COCA, quantidade: 1, preco_unitario: 10 },
    ],
    ...sobrescrever,
  };
}

const codigos = (m: { codigo: string }[]) => m.map((x) => x.codigo);

describe("validarEstruturaVenda — descontos", () => {
  it("desconto por produto válido: nenhum motivo; total final = R$ 22", () => {
    expect(validarEstruturaVenda(ID, venda())).toEqual([]);
    expect(totalEmCentavos(venda().itens)).toBe(2200);
  });

  it("desconto no total válido: nenhum motivo", () => {
    const v = venda({ total: 12, itens: [{ produto_id: CERVEJA, quantidade: 3, preco_unitario: 5 }], desconto_venda: { tipo: "valor", valor: 3 } });
    expect(validarEstruturaVenda(ID, v)).toEqual([]);
  });

  it("REJEITA a combinação das duas modalidades (bloqueante)", () => {
    const v = venda({ desconto_venda: { tipo: "valor", valor: 2 }, total: 20 });
    const motivos = validarEstruturaVenda(ID, v);
    expect(codigos(motivos)).toContain("desconto_combinado");
    expect(motivos.every((m) => m.gravidade === "bloqueante")).toBe(true);
  });

  it("desconto maior que o preço do produto ou que o subtotal: bloqueante", () => {
    expect(codigos(validarEstruturaVenda(ID, venda({ itens: [{ produto_id: CERVEJA, quantidade: 1, preco_unitario: 5, desconto: { tipo: "valor", valor: 6 } }] })))).toContain("desconto_excede");
    const v = venda({ itens: [{ produto_id: CERVEJA, quantidade: 3, preco_unitario: 5 }], desconto_venda: { tipo: "valor", valor: 16 }, total: -1 });
    expect(codigos(validarEstruturaVenda(ID, v))).toContain("desconto_excede");
  });

  it("desconto malformado (tipo, NaN, negativo, > 100%): bloqueante", () => {
    for (const desconto of [{ tipo: "outro", valor: 1 }, { tipo: "valor", valor: NaN }, { tipo: "valor", valor: -1 }, { tipo: "percentual", valor: 150 }, "10%"]) {
      const v = venda({ itens: [{ produto_id: CERVEJA, quantidade: 1, preco_unitario: 5, desconto: desconto as never }] });
      expect(validarEstruturaVenda(ID, v).some((m) => m.gravidade === "bloqueante" && m.codigo.startsWith("desconto"))).toBe(true);
    }
  });

  it("total zerado com desconto: bloqueante (não há como pagar R$ 0,00)", () => {
    const v = venda({ total: 0, itens: [{ produto_id: CERVEJA, quantidade: 1, preco_unitario: 5, desconto: { tipo: "percentual", valor: 100 } }] });
    expect(codigos(validarEstruturaVenda(ID, v))).toContain("total_zerado");
  });

  it("modalidade declarada diferente da derivada: bloqueante", () => {
    expect(codigos(validarEstruturaVenda(ID, venda({ desconto_modo: "SALE" })))).toContain("desconto_modo_incoerente");
    expect(validarEstruturaVenda(ID, venda({ desconto_modo: "ITEM" }))).toEqual([]);
  });

  it("pagamentos precisam fechar com o total JÁ DESCONTADO", () => {
    const certo = venda({ pagamentos: [{ forma: "pix", valor_centavos: 2200 }] });
    expect(validarEstruturaVenda(ID, certo)).toEqual([]);
    const errado = venda({ pagamentos: [{ forma: "pix", valor_centavos: 2500 }] });
    expect(codigos(validarEstruturaVenda(ID, errado))).toContain("pagamentos_invalidos");
  });

  it("venda antiga (sem nenhum campo de desconto) continua válida e com o mesmo total", () => {
    const antiga = { funcionario_id: FUNC, forma_pagamento: "pix", caixa_id: CAIXA, total: 15, itens: [{ produto_id: CERVEJA, quantidade: 3, preco_unitario: 5 }] } as VendaRecebida;
    expect(validarEstruturaVenda(ID, antiga)).toEqual([]);
    expect(totalEmCentavos(antiga.itens)).toBe(1500);
  });
});

describe("avaliarVendaContraReferencia — descontos", () => {
  const ref: ReferenciaVenda = {
    agora: new Date(),
    funcionario: { ativo: true, deleted: false, cargo: "caixa" },
    produtos: new Map([
      [CERVEJA, { preco_venda: 5, ativo: true, deleted: false }],
      [COCA, { preco_venda: 10, ativo: true, deleted: false }],
    ]),
  };

  it("o preço ORIGINAL é conferido com o cadastro: desconto não esconde preço adulterado", () => {
    const v = venda({ total: 18, itens: [{ produto_id: CERVEJA, quantidade: 3, preco_unitario: 4, desconto: { tipo: "valor", valor: 1 } }, { produto_id: COCA, quantidade: 1, preco_unitario: 10 }] });
    // preço informado 4 (= o preço com desconto) diverge do cadastro 5: o servidor não aceita que o desconto seja "embutido" no preço
    expect(codigos(avaliarVendaContraReferencia(v, ref))).toContain("preco_divergente");
  });

  it("total informado errado é divergência; total correto não gera motivo de total", () => {
    expect(codigos(avaliarVendaContraReferencia(venda({ total: 25 }), ref))).toContain("total_incoerente");
    expect(codigos(avaliarVendaContraReferencia(venda(), ref))).not.toContain("total_incoerente");
  });

  it("total correto de desconto no total", () => {
    const v = venda({ total: 12, itens: [{ produto_id: CERVEJA, quantidade: 3, preco_unitario: 5 }], desconto_venda: { tipo: "valor", valor: 3 } });
    expect(codigos(avaliarVendaContraReferencia(v, ref))).not.toContain("total_incoerente");
  });
});
